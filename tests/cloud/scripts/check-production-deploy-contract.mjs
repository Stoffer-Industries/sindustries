#!/usr/bin/env node
// check-production-deploy-contract.mjs — task fb1240c0 (Slice C) static
// check.
//
// The production deploy path is the first thing in this task that can
// touch real production. Every fact it depends on is owned somewhere
// else:
//
//   - the Fly app names              -> the environment manifest
//   - the secret SOURCE names        -> the environment manifest
//   - the deploy gate variable names -> derived from the environment id
//   - the hostnames it smoke-checks  -> infra/cloud/hostname-matrix.json
//   - the Fly config it deploys      -> the shared config + the overlay
//
// Those owners and the two production workflows are separate files, so
// they can drift. This check is the drift check the tech design's Slice C
// asks for:
//
//   "production app names and hostnames agree across the hostname
//    matrix, Fly configs, workflows, and environment manifest"
//
// WHAT A DRIFT MEANS HERE
// ----------------------
// A production app name that disagrees with the manifest does not fail
// loudly. It provisions an app nobody is watching, or smoke-checks a
// hostname that points somewhere else. A production workflow that
// deploys the SHARED Fly config instead of the rendered one deploys the
// STAGING app name and the STAGING CORS origins to production, and the
// deploy succeeds. A workflow that forgets a source name registers
// nineteen app-level values with one source missing and the supervisor
// refuses to start. A source name carrying a staging marker registers a
// staging database on a production app.
//
// Every one of those is invisible until production is already wrong, so
// they are checked statically, on every PR, with no credentials.
//
// The check is pure Node with no deps (the CI job that runs it does not
// pin a Node version). Exits 0 on success, 1 on any violation.
//
// Usage:
//   node tests/cloud/scripts/check-production-deploy-contract.mjs [<repo-root>]
//
// Default repo-root: three parents up from this script.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { exit, stderr, stdout } from 'node:process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(process.argv[2] ?? join(HERE, '..', '..', '..'));

const MATRIX_PATH = 'infra/cloud/hostname-matrix.json';
const PLATFORM_OVERLAY_PATH = 'infra/cloud/fly/platform.production.overlay.toml';
const PLATFORM_SHARED_PATH = 'infra/cloud/fly/platform.fly.toml';
const PROBE_OVERLAY_PATH =
  'infra/cloud/observability/health-probe/fly.production.overlay.toml';
const PROBE_SHARED_PATH = 'infra/cloud/observability/health-probe/fly.toml';
const PLATFORM_WORKFLOW_PATH = '.github/workflows/deploy-production-platform.yml';
const PROBE_WORKFLOW_PATH = '.github/workflows/deploy-production-health-probe.yml';
// The CI workflow that CALLS the production deploy. The production
// deploy workflow is workflow_call only: nothing runs it unless a
// caller exists, so the caller is part of the production deploy
// contract, not a CI detail.
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';

const API_SURFACE_IDS = ['tasks-api', 'budget-api', 'content-scheduler-api'];
const HEALTH_PATH = '/health';

// The duplicate health route that task 564fbe70 Slice B deleted.
// It answered a CONSTANT `version: 'v1'` on every build, so a probe of
// it cannot tell a correct image from a stale one: the route that lies
// is the one that answers 200.
const DUPLICATE_HEALTH_PATH = '/api/v1/health';

// WHERE a live reference to that route can hide. This is deliberately
// NOT "one file": a negative assertion pinned to the production
// workflow alone cannot fail if the path is reintroduced somewhere
// else -- `infra/cloud/bin/deploy`'s PLATFORM_HEALTH_URLS, a probe
// workflow, a service's own route table. The scan therefore covers the
// trees that can PROBE the route.
//
// What is NOT scanned, and why:
//   - `docs/**` -- a tech design or a runbook that mentions the deleted
//     route is a historical record, not a live reference.
//   - `**/*.md` -- the same, for a README.
//   - `**/test/**` and `**/tests/**` -- a test may legitimately assert
//     that the route is GONE (the 404 case is the evidence).
const HEALTH_SCAN_TREES = ['.github/workflows', 'infra', 'packages', 'services'];
const HEALTH_SCAN_EXTENSIONS = new Set([
  '.conf',
  '.env',
  '.js',
  '.cjs',
  '.json',
  '.mjs',
  '.py',
  '.rb',
  '.sh',
  '.sql',
  '.toml',
  '.ts',
  '.tsx',
  '.yaml',
  '.yml',
]);
const HEALTH_SCAN_SKIP_DIRECTORIES = new Set([
  '.git',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
  'test',
  'tests',
  'vendor',
  '__pycache__',
]);

// An extension-less file can still be a script -- `infra/cloud/bin/deploy`
// is one, and it is one of the files a live reference could hide in.
// The size bound keeps a large extension-less binary out of the scan.
const HEALTH_SCAN_MAX_EXTENSIONLESS_BYTES = 512 * 1024;

// The topology the production platform overlay must NOT be able to
// redefine. The renderer refuses these too; this check proves the
// overlay has not started trying. `[[vm]]` is deliberately absent: the
// renderer permits that table only for the narrow memory-only override,
// and its contract tests enforce that shape.
const TOPOLOGY_KEYS = ['[processes]', '[http_service]', '[build]'];

const errors = [];

function fail(message) {
  errors.push(message);
}

function readText(relativePath) {
  try {
    return readFileSync(join(REPO_ROOT, relativePath), 'utf8');
  } catch (error) {
    fail(`${relativePath}: cannot be read (${error.message})`);
    return null;
  }
}

function readJson(relativePath) {
  const text = readText(relativePath);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${relativePath}: is not valid JSON (${error.message})`);
    return null;
  }
}

/**
 * The `[env]` table of a Fly config, as plain key/value pairs.
 *
 * Only the `[env]` table is read: it is the one table that carries
 * environment-owned values, and it is the only one this check compares
 * across files.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
function readEnvTable(text) {
  const env = {};
  let table = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tableMatch = /^\[([^\]]+)\]$/.exec(line);
    if (tableMatch) {
      table = tableMatch[1];
      continue;
    }
    const assignment = /^([A-Za-z0-9_]+)\s*=\s*'([^']*)'\s*$/.exec(line);
    if (assignment && table === 'env') env[assignment[1]] = assignment[2];
  }
  return env;
}

/**
 * The top-level `app` of a Fly config.
 *
 * @param {string} text
 * @returns {string|null}
 */
function readTopLevelApp(text) {
  const match = /^app\s*=\s*'([^']*)'\s*$/m.exec(text);
  return match ? match[1] : null;
}

/**
 * The workflow's steps, as text blocks.
 *
 * The checker is pure Node with no deps, so the YAML is read line-wise:
 * a step starts at `      - name:` and runs until the next step. That
 * is enough to ask the questions that matter here — does this step run
 * before that one, does this step carry this variable — without a YAML
 * parser.
 *
 * @param {string} text
 * @returns {{name: string, text: string}[]}
 */
function readSteps(text) {
  const steps = [];
  let current = null;
  for (const line of text.split('\n')) {
    const start = /^ {6}- name:\s*(.*)$/.exec(line);
    if (start) {
      current = { name: start[1].trim(), text: '' };
      steps.push(current);
      continue;
    }
    if (current && !line.trim().startsWith('#')) current.text += `${line}\n`;
  }
  return steps;
}

/**
 * The environment variable names a step declares.
 *
 * Only the `env:` block of the step is read, and only its keys. The
 * indentation is measured rather than assumed: a hard-coded column made
 * the check vacuous the moment the workflow was re-indented.
 *
 * @param {string} stepText
 * @returns {string[]}
 */
function stepEnvNames(stepText) {
  const names = [];
  let inEnv = false;
  let envIndent = 0;
  for (const rawLine of stepText.split('\n')) {
    if (!inEnv) {
      const envMatch = /^(\s*)env:\s*$/.exec(rawLine);
      if (envMatch) {
        inEnv = true;
        envIndent = envMatch[1].length;
      }
      continue;
    }
    if (rawLine.trim() === '') continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent <= envIndent) {
      inEnv = false;
      continue;
    }
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(rawLine);
    if (match) names.push(match[1]);
  }
  return names;
}

/**
 * The environment manifest and its derived facts.
 *
 * @returns {Promise<object|null>}
 */
async function loadManifest() {
  try {
    const environments = await import(
      pathToFileURL(join(REPO_ROOT, 'infra/cloud/platform/platform-environments.mjs')).href
    );
    const facts = await import(
      pathToFileURL(join(REPO_ROOT, 'infra/cloud/platform/platform-environment-facts.mjs')).href
    );
    const environment = environments.getPlatformEnvironment('production');
    return {
      environment,
      requiredSourceNames: environments.requiredSourceNames(environment),
      allSourceNames: environments.allSourceNames(environment),
      deployGateVariable: facts.buildEnvironmentFacts('production').deployGateVariable,
      provisionGateVariable: facts.buildEnvironmentFacts('production').provisionGateVariable,
      healthProbeDeployGateVariable:
        facts.buildEnvironmentFacts('production').healthProbeDeployGateVariable,
    };
  } catch (error) {
    fail(`the environment manifest could not be loaded (${error.message})`);
    return null;
  }
}

/**
 * Every `flyctl deploy` in a production workflow must deploy the
 * RENDERED config.
 *
 * The rendered config is the shared config with the environment overlay
 * merged onto it, so it carries the production app name and the
 * production CORS origins. The shared config carries the STAGING ones.
 * A deploy that names the shared config therefore deploys staging values
 * to production, and it succeeds — which is why this is a static check
 * and not a runtime one.
 *
 * @param {string} text
 * @param {string} path
 * @param {string} label
 */
function checkDeployUsesRenderedConfig(text, path, label) {
  const steps = readSteps(text);
  const deploySteps = steps.filter((step) => step.text.includes('flyctl deploy'));
  if (deploySteps.length === 0) {
    fail(`${path}: has no "flyctl deploy" step`);
    return;
  }
  const renderSteps = steps.filter((step) => step.text.includes('render-fly-config.mjs'));
  if (renderSteps.length === 0) {
    fail(`${path}: has no step that renders the ${label} Fly config`);
    return;
  }
  const renderStep = renderSteps[0];

  for (const step of deploySteps) {
    const deployLine = step.text.split('\n').find((line) => line.includes('flyctl deploy')) ?? '';

    // The deploy must name the RENDERED config, and never the shared
    // one. A comment cannot satisfy this: the line must BE the command.
    if (!deployLine.includes('$FLY_CONFIG_RENDERED')) {
      fail(
        `${path}: deploys the ${label} config that is not the rendered production config — ` +
          `a shared-config deploy sends the staging app name to production: ${deployLine.trim()}`,
      );
    }
    if (deployLine.includes('$FLY_CONFIG_SHARED')) {
      fail(
        `${path}: the deploy names the SHARED Fly config — a shared-config deploy sends the ` +
          `staging app name to production: ${deployLine.trim()}`,
      );
    }

    // The deploy must come AFTER the render: a deploy that runs first
    // deploys whatever config was left on disk.
    if (steps.indexOf(step) <= steps.indexOf(renderStep)) {
      fail(
        `${path}: the deploy runs BEFORE the ${label} Fly config is rendered — the deploy ` +
          'would use whatever config was left on disk',
      );
    }

    // The deploy's config must be the file the render step writes.
    const renderOut = /--out\s+"(\$[A-Z_]+)"/.exec(renderStep.text)?.[1] ?? null;
    const deployConfig = /--config\s+"(\$[A-Z_]+)"/.exec(deployLine)?.[1] ?? null;
    if (!renderOut || !deployConfig) {
      fail(
        `${path}: the render step's --out and the deploy's --config must name variables ` +
          '(`--out "$VAR"`, `--config "$VAR"`) so the check can prove they are the same file',
      );
    } else if (renderOut !== deployConfig) {
      fail(
        `${path}: the deploy uses ${deployConfig} but the render step writes ${renderOut} — ` +
          'the deploy must use the file the render step produced',
      );
    }

    // The deploy must name the app explicitly. The rendered config
    // carries the app name too, but a stale rendered file would carry a
    // stale app name with it.
    if (!/--app\s+"?\$\{?\{?/.test(deployLine)) {
      fail(
        `${path}: the deploy does not name the target app explicitly (--app) — a rendered ` +
          'config left over from another environment would otherwise decide the target',
      );
    }
  }
}

/**
 * A `flyctl deploy` command must not carry an `--org` flag, and the
 * platform deploy step must still export the org to flyctl.
 *
 * flyctl 0.4.102 registers `--org` PER COMMAND (`apps create`,
 * `secrets set`, ...) and the `deploy` command does not accept it, so
 * `flyctl deploy --org "$FLY_ORG"` aborts before the deploy starts with
 * "Error: unknown flag: --org". The production platform run 47474108996
 * (2026-12-05) failed exactly there — one step AFTER the secret
 * provisioning went green for the first time since 2026-11-26 — so the
 * failure was invisible to CI and only ever appeared in production.
 *
 * The org still reaches flyctl through the `FLY_ORG` environment
 * variable: flyctl's config layer reads it as the default org
 * (internal/config/config.go, v0.4.102: `cfg.Organization =
 * env.FirstOrDefault(cfg.Organization, orgEnvKey, organizationEnvKey)`,
 * with `orgEnvKey = "FLY_ORG"`). The staging deploy proves that
 * channel: the same flyctl and the same token, with no `--org` flag,
 * deployed to an app in that org.
 *
 * So the deploy line must not carry `--org`, and the step that runs
 * the deploy must still export `FLY_ORG` — dropping the flag without
 * exporting the variable would deploy to the WRONG org, silently.
 *
 * @param {string} text
 * @param {string} path
 * @param {{requireOrgEnv?: boolean}} options
 */
function checkDeployOrgResolution(text, path, options = {}) {
  const steps = readSteps(text);
  for (const step of steps) {
    if (!step.text.includes('flyctl deploy')) continue;
    const deployLine =
      step.text.split('\n').find((line) => line.includes('flyctl deploy')) ?? '';

    if (/(^|\s)--org(\s|=|$)/.test(deployLine)) {
      fail(
        `${path}: the deploy passes --org to "flyctl deploy" — flyctl 0.4.102 does not ` +
          'accept that flag on the deploy command and aborts with "unknown flag: --org": ' +
          deployLine.trim(),
      );
    }

    if (options.requireOrgEnv && !stepEnvNames(step.text).includes('FLY_ORG')) {
      fail(
        `${path}: the deploy step does not export FLY_ORG — the org must still reach flyctl ` +
          'through the environment variable, because the deploy command does not take --org',
      );
    }
  }
}

function checkMatrixAgreement(matrix, manifest) {
  if (!matrix || !manifest) return;
  const { environment } = manifest;
  const surfaces = new Map((matrix.surfaces ?? []).map((surface) => [surface.id, surface]));

  for (const id of API_SURFACE_IDS) {
    const surface = surfaces.get(id);
    if (!surface) {
      fail(`${MATRIX_PATH}: has no "${id}" surface`);
      continue;
    }
    if (surface.flyApp !== environment.platformApp) {
      fail(
        `${MATRIX_PATH}: surface "${id}" names flyApp "${surface.flyApp}", but the production ` +
          `manifest names "${environment.platformApp}"`,
      );
    }
    const expectedCname = `${environment.platformApp}.fly.dev`;
    if (surface.cnameTargets?.production !== expectedCname) {
      fail(
        `${MATRIX_PATH}: surface "${id}" has production CNAME target ` +
          `"${surface.cnameTargets?.production}", expected "${expectedCname}"`,
      );
    }
    const stagingHost = String(surface.staging ?? '');
    if (stagingHost.includes('staging') && surface.production === stagingHost) {
      fail(`${MATRIX_PATH}: surface "${id}" has the same hostname in staging and production`);
    }
  }

  const probe = surfaces.get('health-probe');
  if (!probe) {
    fail(`${MATRIX_PATH}: has no "health-probe" surface`);
  } else {
    if (probe.flyApp !== environment.healthProbeApp) {
      fail(
        `${MATRIX_PATH}: surface "health-probe" names flyApp "${probe.flyApp}", but the production ` +
          `manifest names "${environment.healthProbeApp}"`,
      );
    }
    const expectedCname = `${environment.healthProbeApp}.fly.dev`;
    if (probe.cnameTargets?.production !== expectedCname) {
      fail(
        `${MATRIX_PATH}: surface "health-probe" has production CNAME target ` +
          `"${probe.cnameTargets?.production}", expected "${expectedCname}"`,
      );
    }
    // The manifest owns the probe's base URL (the deploy workflow
    // resolves it at runtime), so the two must agree.
    if (environment.healthProbeBaseUrl) {
      const probeOrigin = new URL(environment.healthProbeBaseUrl).origin;
      const expectedOrigin = `https://${probe.production}`;
      if (probeOrigin !== expectedOrigin) {
        fail(
          `the production manifest's healthProbeBaseUrl resolves to ${probeOrigin}, but the ` +
            `hostname matrix names the production host "${probe.production}"`,
        );
      }
    } else {
      fail('the production manifest has no healthProbeBaseUrl for the probe deploy workflow');
    }
  }
}

function checkOverlayAgreement(manifest) {
  if (!manifest) return;
  const { environment } = manifest;

  const platformOverlay = readText(PLATFORM_OVERLAY_PATH);
  if (platformOverlay !== null) {
    const app = readTopLevelApp(platformOverlay);
    if (app !== environment.platformApp) {
      fail(
        `${PLATFORM_OVERLAY_PATH}: names app "${app}", but the production manifest names ` +
          `"${environment.platformApp}"`,
      );
    }
    for (const key of TOPOLOGY_KEYS) {
      if (platformOverlay.includes(key)) {
        fail(
          `${PLATFORM_OVERLAY_PATH}: defines ${key} — the production overlay owns the ` +
            'environment values only; the platform topology is owned by the shared config',
        );
      }
    }
    const env = readEnvTable(platformOverlay);
    for (const [secretName, origins] of Object.entries(environment.corsAllowedOrigins)) {
      const key = `PLATFORM_${secretName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_CORS_ALLOWED_ORIGINS`;
      const expected = origins.join(',');
      if (env[key] === undefined) {
        fail(
          `${PLATFORM_OVERLAY_PATH}: does not set ${key} — an omitted CORS value inherits the ` +
            'SHARED (staging) one, because the merge keeps every shared value the overlay does ' +
            'not own',
        );
      } else if (env[key] !== expected) {
        fail(
          `${PLATFORM_OVERLAY_PATH}: ${key} is "${env[key]}", but the production manifest's ` +
            `CORS origins are "${expected}"`,
        );
      }
    }
    for (const [key, value] of Object.entries(env)) {
      if (value.includes('staging')) {
        fail(`${PLATFORM_OVERLAY_PATH}: ${key} carries a staging value`);
      }
    }
  }

  const probeOverlay = readText(PROBE_OVERLAY_PATH);
  if (probeOverlay !== null) {
    const app = readTopLevelApp(probeOverlay);
    if (app !== environment.healthProbeApp) {
      fail(
        `${PROBE_OVERLAY_PATH}: names app "${app}", but the production manifest names ` +
          `"${environment.healthProbeApp}"`,
      );
    }
  }
}

/**
 * The production probe must watch more often than the staging probe.
 *
 * The staging probe runs once a day because staging is a dev artifact.
 * A production probe left at the daily cadence passes every check while
 * watching nothing, so the comparison is a hard failure, not a warning.
 */
function checkProbeCadence(manifest) {
  if (!manifest) return;
  const shared = readText(PROBE_SHARED_PATH);
  const overlay = readText(PROBE_OVERLAY_PATH);
  if (shared === null || overlay === null) return;

  const stagingEnv = readEnvTable(shared);
  const productionEnv = readEnvTable(overlay);

  for (const key of ['FLY_APP_PROBE_INTERVAL_SECONDS', 'DB_PROBE_INTERVAL_SECONDS']) {
    const stagingValue = Number(stagingEnv[key]);
    const productionValue = Number(productionEnv[key]);
    if (!Number.isFinite(stagingValue) || !Number.isFinite(productionValue)) {
      fail(`${PROBE_OVERLAY_PATH}: ${key} is missing or not a number`);
      continue;
    }
    if (productionValue >= stagingValue) {
      fail(
        `${PROBE_OVERLAY_PATH}: ${key} is ${productionValue}s, which is not tighter than the ` +
          `staging cadence of ${stagingValue}s`,
      );
    }
  }
}

/**
 * The rendered production platform config must still be ONE app with ONE
 * process group.
 */
async function checkRenderedTopology(manifest) {
  if (!manifest) return;
  let renderFlyConfig;
  try {
    ({ renderFlyConfig } = await import(
      pathToFileURL(join(REPO_ROOT, 'infra/cloud/platform/render-fly-config.mjs')).href
    ));
  } catch (error) {
    fail(`the Fly config renderer could not be loaded (${error.message})`);
    return;
  }
  let rendered;
  try {
    ({ rendered } = renderFlyConfig({
      sharedPath: join(REPO_ROOT, PLATFORM_SHARED_PATH),
      overlayPath: join(REPO_ROOT, PLATFORM_OVERLAY_PATH),
      environment: 'production',
    }));
  } catch (error) {
    fail(`the production platform config could not be rendered (${error.message})`);
    return;
  }
  const app = readTopLevelApp(rendered);
  if (app !== manifest.environment.platformApp) {
    fail(
      `the rendered production platform config names app "${app}", expected ` +
        `"${manifest.environment.platformApp}"`,
    );
  }
  const processTables = rendered.match(/^\[processes\]\s*$/gm) ?? [];
  if (processTables.length !== 1) {
    fail(
      `the rendered production platform config has ${processTables.length} [processes] tables, ` +
        'expected exactly 1 — the platform is one app, one process group',
    );
  }
  if (/^\s*release_command\s*=/m.test(rendered)) {
    fail(
      'the rendered production platform config carries a Fly release command — ' +
        'the platform migrations run from the deploy workflow, before "flyctl deploy"',
    );
  }
  const env = readEnvTable(rendered);
  for (const [key, value] of Object.entries(env)) {
    if (key.endsWith('CORS_ALLOWED_ORIGINS') && value.includes('staging')) {
      fail(`the rendered production platform config carries staging CORS origins in ${key}`);
    }
  }
}

/**
 * A workflow must not echo a secret value, and must not trace its own
 * commands (which would print the values it was given).
 *
 * Comment lines are stripped first: the workflow header documents that it
 * never enables `set -x`, and a naive substring search would fail on its
 * own documentation.
 */
function checkNoSecretLogging(text, path, secretNames) {
  const commands = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  // Command tracing prints every command, with its arguments: a traced
  // `flyctl secrets set KEY=$VALUE` prints the value. `set -x`,
  // `set -eux` and `set -o xtrace` are all tracing.
  if (/set\s+-[a-z]*x/.test(commands) || /set\s+-o\s+xtrace/.test(commands)) {
    fail(`${path}: enables command tracing ("set -x") — command tracing can print a secret value`);
  }

  // The secret names the workflow itself references are included, so a
  // workflow that references NO manifest source name is still checked
  // against its own credentials.
  const referenced = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  const names = new Set([...secretNames, ...referenced]);

  // Anything that PRINTS a value is a leak: echo, printf, printenv, env
  // and cat all write to stdout.
  const printing = /\b(echo|printf|printenv|env|cat)\b/;
  for (const line of commands.split('\n')) {
    if (!printing.test(line)) continue;
    for (const name of names) {
      const forms = [
        '${' + name + '}',
        '$' + name,
        '${' + name + ':-',
        '${' + name + ':+',
        '${' + name + '%%',
        '$' + name + ':-',
      ];
      if (forms.some((form) => line.includes(form))) {
        fail(`${path}: prints ${name} — a secret value must never be printed`);
      }
    }
    // The GitHub Actions expression form: `${{ secrets.NAME }}` inside a
    // printing command.
    const expression = /\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}/.exec(line);
    if (expression) {
      fail(`${path}: prints ${expression[1]} — a secret value must never be printed`);
    }
  }
}

/**
 * The provisioning gate must be evaluated BEFORE the provisioning step,
 * and the provisioning step must be gated on it.
 *
 * A secret write restarts the app's Machines, so provisioning is a
 * production mutation and not a no-op. A workflow that provisions
 * before it checks its gate mutates production whatever the gate says.
 *
 * @param {string} text
 * @param {string} path
 * @param {string} provisionGateVariable
 */
function checkProvisionGateOrdering(text, path, provisionGateVariable) {
  const steps = readSteps(text);
  const gateStep = steps.find(
    (step) =>
      /id:\s*provision\b/.test(step.text) && step.text.includes(provisionGateVariable),
  );
  if (!gateStep) {
    fail(`${path}: does not evaluate the provisioning gate "${provisionGateVariable}"`);
    return;
  }
  const provisionStep = steps.find((step) => step.text.includes('platform-provision-secrets.mjs'));
  if (!provisionStep) {
    fail(`${path}: has no provisioning step`);
    return;
  }
  if (steps.indexOf(gateStep) >= steps.indexOf(provisionStep)) {
    fail(
      `${path}: the provisioning gate is evaluated AFTER the provisioning step — a production ` +
        'mutation would happen before its gate',
    );
  }
  if (!/if:[^\n]*steps\.provision\.outputs\.enabled/.test(provisionStep.text)) {
    fail(
      `${path}: the provisioning step is not gated on the provisioning gate ` +
        `(steps.provision.outputs.enabled)`,
    );
  }
}

/**
 * The Fly org must be REQUIRED before the first Fly call.
 *
 * `vars.PRODUCTION_FLY_ORG` expands to the empty string when it is
 * unset, and an empty `--org` makes flyctl act on the CLI's default
 * org — which may not own the production app.
 *
 * @param {string} text
 * @param {string} path
 * @param {string} flyOrgVariable
 */
function checkFlyOrgRequired(text, path, flyOrgVariable) {
  const steps = readSteps(text);
  const orgStep = steps.find((step) => stepEnvNames(step.text).includes(flyOrgVariable));
  if (!orgStep) {
    fail(`${path}: does not reference "${flyOrgVariable}"`);
    return;
  }
  if (!/exit 1/.test(orgStep.text) || !/if \[ -z/.test(orgStep.text)) {
    fail(
      `${path}: does not FAIL when "${flyOrgVariable}" is unset — an empty org makes flyctl ` +
        'act on its default org',
    );
  }
  const firstFlyCall = steps.findIndex(
    (step) =>
      step.text.includes('flyctl deploy') || step.text.includes('platform-provision-secrets.mjs'),
  );
  if (firstFlyCall !== -1 && steps.indexOf(orgStep) > firstFlyCall) {
    fail(
      `${path}: the "${flyOrgVariable}" check runs AFTER the first Fly call — the org must be ` +
        'required before anything is created, written or deployed',
    );
  }
}

/**
 * The probe smoke check must resolve its hostname at runtime.
 *
 * A hard-coded hostname in the workflow is a second copy of a fact the
 * manifest owns, and the old check only asserted that the hostname
 * appeared SOMEWHERE in the file — a comment satisfied it.
 *
 * @param {string} text
 * @param {string} path
 */
function checkProbeSmokeUrl(text, path) {
  const steps = readSteps(text);
  const smokeStep = steps.find((step) => step.name.includes('Smoke check'));
  if (!smokeStep) {
    fail(`${path}: has no smoke-check step`);
    return;
  }
  if (!smokeStep.text.includes('healthProbeOrigin')) {
    fail(
      `${path}: the smoke check does not resolve the probe origin from the environment ` +
        'manifest (healthProbeOrigin) — a hard-coded hostname is a second copy of a fact ' +
        'that drifts',
    );
  }
  if (!/URL="\$\{PROBE_ORIGIN\}\/healthz"/.test(smokeStep.text)) {
    fail(
      `${path}: the smoke check does not build its URL from the resolved probe origin in an ` +
        'executable assignment (URL="${PROBE_ORIGIN}/healthz")',
    );
  }
}

function checkPlatformWorkflow(manifest, matrix) {
  if (!manifest || !matrix) return;
  const text = readText(PLATFORM_WORKFLOW_PATH);
  if (text === null) return;

  if (!/^\s*environment:\s*production\s*$/m.test(text)) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not declare "environment: production"`);
  }
  if (!text.includes('secrets.FLY_API_TOKEN')) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not reference secrets.FLY_API_TOKEN`);
  }
  if (!text.includes(manifest.deployGateVariable)) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: does not use the derived deploy gate ` +
        `"${manifest.deployGateVariable}"`,
    );
  }
  if (!/platform-provision-secrets\.mjs\s*\\\s*\n\s*--environment production/.test(text)) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not provision with "--environment production"`);
  }

  // Every manifest source name must be carried by the PROVISION step, and
  // the workflow must not carry a source name the manifest does not know.
  // The names are read from the steps' `env:` blocks: a source name
  // mentioned only in a COMMENT is not a source the workflow carries.
  //
  // The provision step is where they must appear: it is the step that
  // hands the sources to the provisioner, and therefore the step that
  // registers them with Fly. A source declared only on some other step —
  // the schema-migration step, the approval-credential verifier — would
  // never reach the provisioner, so the union across all steps is not
  // enough: it would let the workflow drop a source from the step that
  // actually uses it.
  //
  // `allSourceNames` — not `sourceNames` — is the set here, because the
  // approval-credential sources live in the manifest's
  // `approvalCredentials` contract (task 3c004590). Reading only
  // `sourceNames` would let the workflow drop the operator credential
  // array without the check noticing, which is the exact regression the
  // contract exists to catch: the deploy would then register a
  // one-actor credential set and wipe every agent registration.
  const sourceNames = manifest.allSourceNames;
  const steps = readSteps(text);
  const provisionStep = steps.find((step) =>
    step.text.includes('platform-provision-secrets.mjs'),
  );
  const declaredNames = new Set(
    provisionStep ? stepEnvNames(provisionStep.text) : [],
  );
  for (const name of sourceNames) {
    if (!declaredNames.has(name)) {
      fail(`${PLATFORM_WORKFLOW_PATH}: does not provide the source "${name}"`);
    }
  }
  const allowedEnvNames = new Set([
    ...sourceNames,
    'FLY_API_TOKEN',
    'FLY_ORG',
    manifest.deployGateVariable,
    manifest.provisionGateVariable,
    manifest.environment.flyOrgVariable,
  ]);
  for (const step of steps) {
    for (const name of stepEnvNames(step.text)) {
      if (!allowedEnvNames.has(name)) {
        fail(
          `${PLATFORM_WORKFLOW_PATH}: step "${step.name}" declares "${name}", which is not a ` +
            'production source name in the environment manifest',
        );
      }
    }
  }

  // The deploy must use the RENDERED production config. A workflow that
  // deploys the shared config deploys the staging app name and the
  // staging CORS origins to production, and it succeeds.
  if (!text.includes('infra/cloud/fly/platform.production.fly.toml')) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: does not deploy the rendered production config ` +
        '(infra/cloud/fly/platform.production.fly.toml)',
    );
  }
  if (!text.includes('render-fly-config.mjs')) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not render the production Fly config`);
  }
  checkDeployUsesRenderedConfig(text, PLATFORM_WORKFLOW_PATH, 'platform');
  checkDeployOrgResolution(text, PLATFORM_WORKFLOW_PATH, { requireOrgEnv: true });

  // The smoke checks must target the production hostnames the matrix
  // names. The workflow resolves them from the environment manifest
  // (the owner of the production base URLs) rather than writing them
  // out, so the check asserts the resolution AND that the manifest's
  // origins agree with the matrix.
  const surfaces = new Map((matrix.surfaces ?? []).map((surface) => [surface.id, surface]));
  const manifestOrigins = manifest.environment.apiBaseUrls ?? {};
  const smokeSurfaces = [];
  const surfaceListMatch = /for surface in ([A-Za-z0-9 ]+); do/.exec(text);
  const surfaceList = surfaceListMatch
    ? surfaceListMatch[1].trim().split(/\s+/).filter(Boolean)
    : null;
  if (!surfaceList) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not iterate the manifest's production API surfaces`);
  }
  for (const id of API_SURFACE_IDS) {
    const surface = surfaces.get(id);
    if (!surface) {
      fail(`${MATRIX_PATH}: has no "${id}" surface — its origin agreement cannot be checked`);
      continue;
    }
    const key = id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const baseUrl = manifestOrigins[key];
    if (!baseUrl) {
      fail(
        `the production manifest has no apiBaseUrls.${key}, so the deploy workflow has no ` +
          `production origin to smoke-check for "${id}"`,
      );
      continue;
    }
    const origin = new URL(baseUrl).origin;
    const expectedOrigin = `https://${surface.production}`;
    if (origin !== expectedOrigin) {
      fail(
        `the production manifest's apiBaseUrls.${key} resolves to ${origin}, but the hostname ` +
          `matrix names the production host "${surface.production}"`,
      );
    }
    if (!text.includes('apiOrigins.${surface}')) {
      fail(
        `${PLATFORM_WORKFLOW_PATH}: does not resolve the production origins from the manifest ` +
          '(apiOrigins.${surface})',
      );
    }
    smokeSurfaces.push(...(surfaceList ?? []));
  }

  // The workflow iterates a fixed list of manifest surfaces. That list
  // must be exactly the manifest's own set: a missing surface is a
  // service that is never smoke-checked, and an extra one is a surface
  // the manifest does not own.
  const manifestSurfaceKeys = Object.keys(manifestOrigins);
  const uniqueSmoke = [...new Set(smokeSurfaces)].sort();
  const expectedSmoke = [...manifestSurfaceKeys].sort();
  if (uniqueSmoke.join(',') !== expectedSmoke.join(',')) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: smoke-checks [${uniqueSmoke.join(', ')}], but the production ` +
        `manifest's apiBaseUrls are [${expectedSmoke.join(', ')}]`,
    );
  }
  if (text.includes('staging.sindustries.co.nz')) {
    fail(`${PLATFORM_WORKFLOW_PATH}: references a staging hostname`);
  }

  checkNoSecretLogging(text, PLATFORM_WORKFLOW_PATH, sourceNames);
  checkProvisionGateOrdering(text, PLATFORM_WORKFLOW_PATH, manifest.provisionGateVariable);
  checkFlyOrgRequired(text, PLATFORM_WORKFLOW_PATH, manifest.environment.flyOrgVariable);
  checkApprovalCredentialContract(manifest, steps);
  checkApprovalCredentialVerifierCondition(steps);
  checkPlatformMigrationStep(steps);
}

/**
 * The approval-credential contract must reach the production workflow.
 *
 * Three things have to hold, and each of them is a regression this
 * check exists to catch (task 3c004590):
 *
 *   1. The manifest REQUIRES the operator credential array. A contract
 *      whose operator source is optional would let the provisioner
 *      register a credential set with no agent writers — the silent
 *      wipe, one layer down.
 *   2. The workflow provides the operator array as a GitHub Environment
 *      SECRET, bound to the source name the manifest names. A workflow
 *      that passed a single token where the array belongs would restore
 *      exactly the replacement behaviour the task removes.
 *   3. The live verifier runs AFTER the canary deploy. Before the
 *      deploy the identity endpoint does not exist yet, so a verifier
 *      placed earlier would either fail the deploy or — worse — be
 *      skipped by a gate that never reaches it.
 *
 * @param {object} manifest
 * @param {{name: string, text: string}[]} steps
 */
function checkApprovalCredentialContract(manifest, steps) {
  if (!manifest) return;
  const contracts = manifest.environment.approvalCredentials ?? {};
  const required = new Set(manifest.requiredSourceNames ?? []);

  for (const [service, contract] of Object.entries(contracts)) {
    if (contract.operatorCredentialsRequired !== false) {
      if (!required.has(contract.operatorCredentialsSource)) {
        fail(
          `the production manifest does not require the ${service} operator credential source ` +
            `"${contract.operatorCredentialsSource}" — a deploy could then register a credential ` +
            'set with no agent writers',
        );
      }
    }

    // The operator array must arrive as the Environment secret the
    // manifest names, not as a single token under another name.
    const bound = new RegExp(
      `${contract.operatorCredentialsSource}:\\s*\\$\\{\\{\\s*secrets\\.${contract.operatorCredentialsSource}\\s*\\}\\}`,
    );
    if (!bound.test(steps.map((step) => step.text).join('\n'))) {
      fail(
        `${PLATFORM_WORKFLOW_PATH}: does not provide the ${service} operator credential array ` +
          `"${contract.operatorCredentialsSource}" as the GitHub Environment secret of the same name`,
      );
    }

    if (!Array.isArray(contract.operatorActors) || contract.operatorActors.length === 0) {
      fail(
        `the production manifest declares no operator actors for ${service}, so a deploy would ` +
          'register a credential set with no agent writers',
      );
    }
  }

  // The live verifier, and its position.
  const verifierIndex = steps.findIndex((step) =>
    step.text.includes('verify-platform-approval-credentials.mjs'),
  );
  if (verifierIndex === -1) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: does not run the live approval-credential verifier ` +
        '(infra/cloud/platform/verify-platform-approval-credentials.mjs). Fly exposes secret ' +
        'digests, not values, so without this step nothing proves that the credentials the ' +
        'deploy registered still authenticate as their intended actors.',
    );
    return;
  }
  const deployIndex = steps.findIndex((step) => step.text.includes('flyctl deploy'));
  if (deployIndex === -1) {
    fail(`${PLATFORM_WORKFLOW_PATH}: does not contain a canary deploy step`);
    return;
  }
  if (verifierIndex < deployIndex) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: runs the approval-credential verifier BEFORE the canary deploy. ` +
        'The identity endpoint only exists once the new code is serving, so the verifier must ' +
        'run after the deploy.',
    );
  }
  if (!steps[verifierIndex].text.includes('--environment production')) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: the approval-credential verifier does not target the ` +
        'production environment (--environment production)',
    );
  }
  for (const [service, contract] of Object.entries(contracts)) {
    for (const source of [
      contract.platformTokenSource,
      contract.operatorCredentialsSource,
    ]) {
      if (!stepEnvNames(steps[verifierIndex].text).includes(source)) {
        fail(
          `${PLATFORM_WORKFLOW_PATH}: the approval-credential verifier does not receive the ` +
            `${service} credential source "${source}", so it cannot verify those credentials`,
        );
      }
    }
  }
}

/**
 * The gates the approval-credential verifier is conditioned on.
 *
 * The verifier is the only proof that the credentials the deploy
 * registered still authenticate as their INTENDED actors. It is worth
 * exactly nothing if it does not run, and a narrowed if-condition is
 * the quietest possible failure: drop either gate and the verifier
 * stops executing on the merges that need it, while every other
 * assertion in this file stays green.
 *
 * So the condition must still require BOTH the deploy and the
 * provision, joined by &&. An || would let the verifier run in a state
 * it was not written for, and a missing condition would run it on
 * every invocation of the workflow.
 *
 * @param {{name: string, text: string}[]} steps
 */
function checkApprovalCredentialVerifierCondition(steps) {
  const verifierIndex = steps.findIndex((step) =>
    step.text.includes('verify-platform-approval-credentials.mjs'),
  );
  // A missing verifier is already reported by the caller.
  if (verifierIndex === -1) return;

  const condition = stepIfCondition(steps[verifierIndex].text);
  if (!condition) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: the approval-credential verifier has no if-condition, so it ` +
        'runs on every invocation of the production deploy workflow instead of only after a ' +
        'deploy AND a provision',
    );
    return;
  }

  if (condition.includes('||')) {
    fail(
      `${PLATFORM_WORKFLOW_PATH}: the approval-credential verifier if-condition joins its gates ` +
        `with || instead of && (it is \"${condition}\"), so the verifier can run when only one ` +
        'of the deploy and the provision ran',
    );
    return;
  }

  const conjuncts = condition.split('&&').map((part) => part.trim());
  for (const gate of [
    'steps.deploy.outputs.enabled',
    'steps.provision.outputs.enabled',
  ]) {
    const satisfied = conjuncts.some(
      (part) => part.includes(gate) && /==\s*['\"]true['\"]/.test(part),
    );
    if (!satisfied) {
      fail(
        `${PLATFORM_WORKFLOW_PATH}: the approval-credential verifier if-condition does not ` +
          `require ${gate} == 'true' (it is \"${condition}\"), so the verifier can be skipped ` +
          'while the production approval credentials are still unverified',
      );
    }
  }
}

/**
 * The `if:` condition of a workflow step.
 *
 * The condition is read from the step text, which never contains a
 * comment line, so a commented-out condition cannot pass for a live
 * one.
 *
 * @param {string} stepText
 * @returns {string|null}
 */
function stepIfCondition(stepText) {
  const match = /^[ \t]*if:[ \t]*(.+)$/m.exec(stepText);
  return match ? match[1].trim() : null;
}

/**
 * The platform schema migrations must run from the deploy workflow, and
 * the platform Fly config must carry NO release command.
 *
 * A Fly release command is judged by ONE machine-level exit field, on a
 * machine Fly destroys as soon as the command completes. On 2026-12-05
 * that field read -1 while the guest exit code was 0 and all three
 * schemas had migrated, so flyctl aborted a deploy whose migrations had
 * already succeeded (design:
 * docs/specs/platform-migrations-in-deploy-workflow-tech-design.md).
 *
 * The migration therefore runs as an explicit workflow step, BEFORE
 * `flyctl deploy`, so the runner observes the migration's own exit
 * status and the app stays on the old version when it fails.
 *
 * @param {{name: string, text: string}[]} steps
 */
function checkPlatformMigrationStep(steps) {
  const migrationIndex = steps.findIndex((step) =>
    step.text.includes('prisma:migrate:platform'),
  );
  const deployIndex = steps.findIndex((step) => step.text.includes('flyctl deploy'));

  if (migrationIndex === -1) {
    fail(
      PLATFORM_WORKFLOW_PATH +
        ': does not run the platform schema migrations (prisma:migrate:platform) — ' +
        'the platform Fly config carries no release command, so a deploy that skips ' +
        'this step would apply no migration at all',
    );
    return;
  }
  if (deployIndex !== -1 && migrationIndex > deployIndex) {
    fail(
      PLATFORM_WORKFLOW_PATH +
        ': runs the platform schema migrations AFTER the canary deploy — the ' +
        'migrations must apply before the new version starts serving',
    );
  }

  const migrationStep = steps[migrationIndex];
  if (!migrationStep.text.includes('--environment production')) {
    fail(
      PLATFORM_WORKFLOW_PATH +
        ': the platform schema migration step does not select the production ' +
        'environment — the source DSNs would be resolved against another manifest',
    );
  }
  for (const source of [
    'PRODUCTION_TASKS_API_DATABASE_URL',
    'PRODUCTION_BUDGET_API_DATABASE_URL',
    'PRODUCTION_CONTENT_SCHEDULER_API_DATABASE_URL',
  ]) {
    if (!migrationStep.text.includes(source)) {
      fail(
        PLATFORM_WORKFLOW_PATH +
          ': the platform schema migration step does not pass ' +
          source +
          ' — the migration would run without a database to migrate',
      );
    }
  }
}

/**
 * Neither the shared platform config nor the production overlay may
 * define a Fly release command.
 *
 * The migrations run from the deploy workflow (see
 * checkPlatformMigrationStep), so a release command left in the shared
 * config would put the platform back on the fragile path — and silently:
 * the deploy would still succeed, and the failure would come back later
 * as an aborted deploy whose migrations had already applied.
 */
function checkNoFlyReleaseCommand() {
  const shared = readText(PLATFORM_SHARED_PATH);
  if (shared !== null && /^\s*release_command\s*=/m.test(shared)) {
    fail(
      PLATFORM_SHARED_PATH +
        ': defines a Fly release command — the platform migrations run from ' +
        'the deploy workflow, before "flyctl deploy"',
    );
  }
  const overlay = readText(PLATFORM_OVERLAY_PATH);
  if (overlay !== null && /^\s*release_command\s*=/m.test(overlay)) {
    fail(
      PLATFORM_OVERLAY_PATH +
        ': defines a Fly release command — the overlay owns environment values only',
    );
  }
}

/**
 * The jobs of a workflow file, read line-wise.
 *
 * The checker is pure Node with no deps, so the YAML is read the way
 * the rest of this file reads it: a job starts at a two-space
 * indented key and runs until the next one.
 *
 * @param {string} text
 * @returns {{name: string, text: string}[]}
 */
function readJobs(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const jobs = [];
  let current = null;
  for (const line of lines.slice(start < 0 ? 0 : start + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      current = { name: header[1], text: '' };
      jobs.push(current);
      continue;
    }
    if (current) current.text += line + '\n';
  }
  return jobs;
}

/**
 * The production platform deploy must be REACHABLE from a merge to main.
 *
 * deploy-production-platform.yml is workflow_call only. Until task
 * 3c004590 added a caller to ci.yml the workflow had ZERO runs: the
 * provisioner never ran, so the merged approval-credential set was
 * never deployed and the live credential set could only ever have
 * been changed by hand.
 *
 * A caller that disappears is not a quiet regression. The production
 * platform silently stops being deployed and the symptom - agent
 * writes failing on production - arrives later and looks unrelated to
 * the change that removed it. So the caller's existence, and the
 * gates that keep a production deploy off a pull request, are checked
 * here.
 */
function checkProductionPlatformCaller() {
  const text = readText(CI_WORKFLOW_PATH);
  if (text === null) return;

  const callers = readJobs(text).filter((job) =>
    job.text.includes('uses: ./.github/workflows/deploy-production-platform.yml'),
  );

  if (callers.length === 0) {
    fail(
      CI_WORKFLOW_PATH +
        ': has no job calling deploy-production-platform.yml, so the production platform ' +
        'deploy never runs and the merged approval-credential set is never deployed',
    );
    return;
  }
  if (callers.length > 1) {
    fail(
      CI_WORKFLOW_PATH +
        ': ' +
        callers.length +
        ' jobs call deploy-production-platform.yml (' +
        callers.map((job) => job.name).join(', ') +
        '); exactly one caller is expected',
    );
  }

  const caller = callers[0];
  if (!/github\.event_name == 'push'/.test(caller.text)) {
    fail(
      CI_WORKFLOW_PATH +
        ': the ' +
        caller.name +
        ' job that calls deploy-production-platform.yml does not require a push event, ' +
        'so a pull request could deploy production',
    );
  }
  if (!/github\.ref == 'refs\/heads\/main'/.test(caller.text)) {
    fail(
      CI_WORKFLOW_PATH +
        ': the ' +
        caller.name +
        ' job that calls deploy-production-platform.yml is not restricted to ' +
        'refs/heads/main',
    );
  }
  if (!/needs\.merge-gate\.result == 'success'/.test(caller.text)) {
    fail(
      CI_WORKFLOW_PATH +
        ': the ' +
        caller.name +
        ' job that calls deploy-production-platform.yml does not wait for a green ' +
        'merge gate',
    );
  }
  if (!/secrets: inherit/.test(caller.text)) {
    fail(
      CI_WORKFLOW_PATH +
        ': the ' +
        caller.name +
        ' job that calls deploy-production-platform.yml does not inherit secrets',
    );
  }
}

function checkProbeWorkflow(manifest, matrix) {
  if (!manifest || !matrix) return;
  const text = readText(PROBE_WORKFLOW_PATH);
  if (text === null) return;

  if (!/^\s*environment:\s*production\s*$/m.test(text)) {
    fail(`${PROBE_WORKFLOW_PATH}: does not declare "environment: production"`);
  }
  if (!text.includes('secrets.FLY_API_TOKEN')) {
    fail(`${PROBE_WORKFLOW_PATH}: does not reference secrets.FLY_API_TOKEN`);
  }
  if (!text.includes(manifest.healthProbeDeployGateVariable)) {
    fail(
      `${PROBE_WORKFLOW_PATH}: does not use the derived health-probe deploy gate ` +
        `"${manifest.healthProbeDeployGateVariable}"`,
    );
  }
  if (!text.includes('infra/cloud/observability/health-probe/fly.production.fly.toml')) {
    fail(
      `${PROBE_WORKFLOW_PATH}: does not deploy the rendered production probe config ` +
        '(infra/cloud/observability/health-probe/fly.production.fly.toml)',
    );
  }
  if (!text.includes('render-fly-config.mjs')) {
    fail(`${PROBE_WORKFLOW_PATH}: does not render the production probe Fly config`);
  }
  checkDeployUsesRenderedConfig(text, PROBE_WORKFLOW_PATH, 'health-probe');
  checkDeployOrgResolution(text, PROBE_WORKFLOW_PATH);

  const probe = (matrix.surfaces ?? []).find((surface) => surface.id === 'health-probe');
  if (!probe) {
    fail(`${MATRIX_PATH}: has no "health-probe" surface`);
  }
  if (text.includes('staging.sindustries.co.nz')) {
    fail(`${PROBE_WORKFLOW_PATH}: references a staging hostname`);
  }

  checkNoSecretLogging(text, PROBE_WORKFLOW_PATH, []);
  checkProbeSmokeUrl(text, PROBE_WORKFLOW_PATH);
}

/**
 * The deploy must inject the INTENDED commit SHA.
 *
 * `GIT_COMMIT_SHA` is the platform's ONLY build-identity signal: the
 * services serve it as `version` on their root health route. A deploy
 * that injects no SHA produces an image whose `version` is null, and a
 * deploy that injects the WRONG SHA produces an image that reports a
 * build identity nobody intended -- which is the same failure wearing
 * a value.
 *
 * The assertion is an INVARIANT, not a transcription of the command
 * line: the SHA the deploy carries must be the workflow's own commit
 * reference (`github.sha`), and not a literal. Slice B rewrites the
 * SMOKE step of this same workflow, and an assertion pinned to the
 * exact text of a command line would go red on a reformat.
 *
 * @param {string} text
 * @param {string} path
 */
function checkDeployInjectsIntendedSha(text, path) {
  const steps = readSteps(text);
  const deploySteps = steps.filter((step) => step.text.includes('flyctl deploy'));
  if (deploySteps.length === 0) {
    fail(`${path}: has no "flyctl deploy" step, so the version signal cannot be checked`);
    return;
  }
  for (const step of deploySteps) {
    // The value is either a GitHub expression (`${{ github.sha }}`, which
    // carries spaces) or a single bare token. The expression is matched
    // FIRST so the bare-token alternative cannot truncate it.
    const match = /--env[= ]+GIT_COMMIT_SHA=(\$\{\{[^}]*\}\}|\S+)/.exec(step.text);
    if (!match) {
      fail(
        `${path}: the deploy step "${step.name}" injects no GIT_COMMIT_SHA -- the image ` +
          'would carry no build identity',
      );
      continue;
    }
    const value = match[1];
    if (!value.includes('github.sha')) {
      fail(
        `${path}: the deploy step "${step.name}" injects GIT_COMMIT_SHA=${value}, which is ` +
          "not the workflow's own commit SHA (github.sha)",
      );
    }
  }
}

/**
 * The smoke check must probe the ROOT health route.
 *
 * The root route is the one that carries the build identity. A smoke
 * check that probes any OTHER health path -- the deleted
 * `/api/v1/health`, or a versioned prefix -- answers 200 from a route
 * that says nothing about the build, and the smoke check passes on a
 * stale image.
 *
 * The invariant is the PATH, not the line: every health path the smoke
 * step names must be the root one. Slice B rewrites this block, and a
 * rewritten block that still probes the root health path must stay
 * green.
 *
 * @param {string} text
 * @param {string} path
 */
function checkSmokeProbesRootHealth(text, path) {
  const steps = readSteps(text);
  const smokeSteps = steps.filter((step) => step.text.includes('apiOrigins.${surface}'));
  if (smokeSteps.length === 0) {
    fail(`${path}: has no smoke step that resolves the production origins from the manifest`);
    return;
  }
  for (const step of smokeSteps) {
    // A path-like token that names a health route. A URL's scheme and
    // host are not a path, so a token that carries "//" is skipped.
    const tokens = step.text.match(/\/[A-Za-z0-9._/-]*health\b/gi) ?? [];
    for (const token of tokens) {
      if (token.includes('//')) continue;
      if (token !== HEALTH_PATH) {
        fail(
          `${path}: the smoke step "${step.name}" probes "${token}", but the build identity ` +
            `is served on "${HEALTH_PATH}"`,
        );
      }
    }
  }
}

/**
 * The smoke check must COMPARE the served version with the intended SHA.
 *
 * "The URL answers 200" is not proof that the right build is serving.
 * The served `version` is the platform's only build-identity signal, so
 * a stale or mis-built image passes a smoke check that only asks
 * whether the route answers. On 2026-12-15 a production image built
 * from a non-git export directory answered 200 for seven hours while
 * serving no commit SHA at all.
 *
 * The assertion is an INVARIANT, not a transcription of the shell:
 *
 *   1. the INTENDED SHA must be the workflow's own commit (`github.sha`);
 *   2. the health response body must NOT be discarded -- the served
 *      version lives IN that body, so `curl ... >/dev/null` makes the
 *      comparison impossible to write at all;
 *   3. a `version` field must be read out of that body;
 *   4. the served value must be COMPARED with the intended one;
 *   5. the failure must name BOTH the served and the intended SHA --
 *      "the served version is wrong" is only actionable next to "the
 *      version we meant to deploy"; and
 *   6. a mismatch must FAIL the workflow.
 *
 * The variable names are deliberately not pinned: the shell may call
 * them anything, as long as the comparison is between the served value
 * and the intended commit.
 *
 * @param {string} text
 * @param {string} path
 */
function checkSmokeComparesServedVersion(text, path) {
  const steps = readSteps(text);
  const smokeSteps = steps.filter((step) => step.text.includes('apiOrigins.${surface}'));
  if (smokeSteps.length === 0) {
    fail(`${path}: has no smoke step that resolves the production origins from the manifest`);
    return;
  }
  for (const step of smokeSteps) {
    // 1. The intended SHA is the workflow's own commit.
    const intended = /([A-Za-z_][A-Za-z0-9_]*)="?\$\{\{\s*github\.sha\s*\}\}"?/.exec(
      step.text,
    );
    if (!intended) {
      fail(
        `${path}: the smoke step "${step.name}" does not read the INTENDED commit SHA ` +
          '(github.sha) - a served version cannot be compared against an intent that is ' +
          'not named',
      );
      continue;
    }

    // 2. The response body must survive the request.
    const curlLines = step.text.split('\n').filter((line) => /\bcurl\b/.test(line));
    if (curlLines.length === 0) {
      fail(`${path}: the smoke step "${step.name}" does not call curl`);
      continue;
    }
    if (curlLines.some((line) => />\s*\/dev\/null/.test(line))) {
      fail(
        `${path}: the smoke step "${step.name}" discards the health response body ` +
          '(curl ... >/dev/null) - the served version lives IN that body, so discarding ' +
          'it makes the comparison impossible to make at all',
      );
      continue;
    }

    // 3. The served version must be read out of the body.
    if (!/version/.test(step.text)) {
      fail(
        `${path}: the smoke step "${step.name}" never reads a "version" field - the served ` +
          'build identity is not read, so nothing is compared',
      );
      continue;
    }

    // 4. The comparison itself.
    const comparison =
      /if \[ "?\$([A-Za-z_][A-Za-z0-9_]*)"? != "?\$([A-Za-z_][A-Za-z0-9_]*)"? \]; then/.exec(
        step.text,
      );
    if (!comparison) {
      fail(
        `${path}: the smoke step "${step.name}" does not COMPARE the served version with the ` +
          'intended SHA - a smoke check that only asks whether the route answers accepts a ' +
          'stale image',
      );
      continue;
    }
    const [left, right] = [comparison[1], comparison[2]];
    if (!left.includes(intended[1]) && !right.includes(intended[1])) {
      fail(
        `${path}: the smoke step "${step.name}" compares "${left}" with "${right}", neither of ` +
          `which is the intended commit SHA (${intended[1]})`,
      );
      continue;
    }
    const served = left.includes(intended[1]) ? right : left;

    // 5. The failure must name BOTH sides.
    const errorLines = step.text.split('\n').filter((line) => line.includes('::error::'));
    const namesBoth = errorLines.some(
      (line) => line.includes('$' + served) && line.includes('$' + intended[1]),
    );
    if (!namesBoth) {
      fail(
        `${path}: the smoke step "${step.name}" does not name BOTH the served version ` +
          `($${served}) and the intended SHA ($${intended[1]}) in its failure message - ` +
          '"the served version is wrong" is only actionable next to "the version we meant to ' +
          'deploy"',
      );
    }

    // 6. A mismatch must fail the workflow.
    if (!/failed=1/.test(step.text) && !/exit 1/.test(step.text)) {
      fail(
        `${path}: the smoke step "${step.name}" does not FAIL the workflow when the served ` +
          'version differs from the intended SHA',
      );
    }
  }
}

/**
 * No live file may reference the deleted duplicate health route.
 *
 * The route answered a CONSTANT version, so a probe of it cannot
 * distinguish a correct image from a stale one. It was deleted
 * (task 564fbe70 Slice B); what this check stops is its RETURN, in
 * any file that could carry a live probe -- the deploy tooling, a
 * workflow, a service's own route table.
 *
 * @param {string} root
 */
function checkNoDuplicateHealthRoute(root) {
  for (const file of listHealthScanFiles(root)) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    if (text.includes(DUPLICATE_HEALTH_PATH)) {
      fail(
        `${file}: references "${DUPLICATE_HEALTH_PATH}" -- that health route was deleted ` +
          '(it answered a constant version), and a probe of it cannot tell a correct build ' +
          'from a stale one',
      );
    }
  }
}

/**
 * Every file in the scanned trees that could carry a live reference.
 *
 * @param {string} root
 * @returns {string[]} repo-root-relative paths, sorted
 */
function listHealthScanFiles(root) {
  const found = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (HEALTH_SCAN_SKIP_DIRECTORIES.has(entry.name)) continue;
        walk(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const dot = entry.name.lastIndexOf('.');
      if (dot === -1) {
        // An extension-less file: a script (`infra/cloud/bin/deploy`) is
        // scannable, a large binary is not.
        let size = 0;
        try {
          size = statSync(join(directory, entry.name)).size;
        } catch {
          continue;
        }
        if (size > HEALTH_SCAN_MAX_EXTENSIONLESS_BYTES) continue;
      } else if (!HEALTH_SCAN_EXTENSIONS.has(entry.name.slice(dot).toLowerCase())) {
        continue;
      }
      found.push(relative(root, join(directory, entry.name)));
    }
  };
  for (const tree of HEALTH_SCAN_TREES) walk(join(root, tree));
  return found.sort();
}

async function main() {
  const manifest = await loadManifest();
  const matrix = readJson(MATRIX_PATH);

  checkMatrixAgreement(matrix, manifest);
  checkOverlayAgreement(manifest);
  checkNoFlyReleaseCommand();
  checkProbeCadence(manifest);
  await checkRenderedTopology(manifest);
  checkPlatformWorkflow(manifest, matrix);
  checkProbeWorkflow(manifest, matrix);
  checkProductionPlatformCaller();

  // The version-signal contract of the production deploy path (task
  // a40542a6, AC3). These assertions are written as INVARIANTS
  // so they stay true across the live-comparison slice that rewrites
  // the same smoke block.
  const platformWorkflow = readText(PLATFORM_WORKFLOW_PATH);
  if (platformWorkflow !== null) {
    checkDeployInjectsIntendedSha(platformWorkflow, PLATFORM_WORKFLOW_PATH);
    checkSmokeProbesRootHealth(platformWorkflow, PLATFORM_WORKFLOW_PATH);
    // Slice B's half of the version-signal contract (AC3): the live
    // comparison the smoke step makes, asserted statically so it is
    // verified on every PR without credentials.
    checkSmokeComparesServedVersion(platformWorkflow, PLATFORM_WORKFLOW_PATH);
  }
  checkNoDuplicateHealthRoute(REPO_ROOT);

  if (errors.length > 0) {
    stderr.write('production deploy contract check failed:\n');
    for (const error of errors) stderr.write(`  - ${error}\n`);
    exit(1);
  }
  stdout.write('production deploy contract check: ok\n');
  exit(0);
}

await main();
