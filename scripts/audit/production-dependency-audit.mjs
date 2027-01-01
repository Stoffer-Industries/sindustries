#!/usr/bin/env node
/**
 * Production-dependency audit gate.
 *
 * Task: 1cbf0b19-c17e-4c15-b2c1-26cec29e18d5 (AC6 / AC7).
 *
 * `npm audit` reports a raw count, and a raw count cannot be triaged: this
 * repo's production closure holds Windows-only advisories, Expo and Metro
 * build tooling, and browser-only libraries next to packages that sit directly
 * on a request path. The gate makes the number that matters the one that is
 * enforced:
 *
 *   - the gate scope is `npm audit --omit=dev` (the PRODUCTION closure);
 *   - a finding is IN SCOPE when its package is in the production closure of a
 *     shipped server or a shipped web app;
 *   - a finding is ON A REQUEST PATH when untrusted request input reaches the
 *     package's parsing surface — that is the set a fix must close;
 *   - every in-scope critical/high finding must carry a recorded DECISION
 *     ('fixed' or 'accepted' with a written rationale);
 *   - a NEW in-scope critical/high finding, or one that was decided 'fixed' and
 *     is present again, fails the gate.
 *
 * Usage:
 *   node scripts/audit/production-dependency-audit.mjs              # gate (CI)
 *   node scripts/audit/production-dependency-audit.mjs --report     # JSON report
 *   node scripts/audit/production-dependency-audit.mjs --write-baseline
 *
 * Exit codes: 0 = gate passed, 1 = gate failed, 2 = could not evaluate.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = join(ROOT, 'docs/repo-audits/production-dependency-audit-baseline.json');

/**
 * Shipped runtime roots. A root is "shipped" when its production dependency
 * closure is deployed to a customer-facing surface.
 *
 * SERVER roots are the platform deploy filter (services/**, packages/otel-node,
 * packages/budget-domain, infra/cloud/**). WEB roots are the deployed browser
 * apps. The Expo mobile app is a separate bucket: its closure reaches the
 * Expo/Metro toolchain, which is build tooling, not a request path.
 */
const SERVER_ROOTS = [
  'services/tasks-api',
  'services/budget-api',
  'services/content-scheduler-api',
  'services/gymtrack-mcp',
  'infra/cloud/observability/health-probe',
  'packages/otel-node',
  'packages/service-auth',
  'packages/budget-domain',
];
const WEB_ROOTS = ['apps/tasks', 'apps/mission-control', 'apps/website', 'apps/gymtrack'];
const MOBILE_ROOTS = ['apps/budget-mobile'];

/**
 * Findings whose advisory failure mode is reachable from untrusted request
 * input in a shipped surface. These are the ones a pin has to close.
 */
const REQUEST_PATH = new Set([
  'proxy-addr',
  'body-parser',
  'dompurify',
  'zod',
  '@opentelemetry/propagator-jaeger',
  '@opentelemetry/sdk-node',
  'react-router',
]);

/**
 * Findings this change closed. They stay in the baseline so the record is a
 * diff of REACHABLE findings over time, and the gate fails if one of them
 * comes back.
 */
const FIXED = {
  'proxy-addr': {
    advisories: ['https://github.com/advisories/GHSA-jqcg-44mw-7w3h'],
    rationale:
      'GHSA-jqcg-44mw-7w3h: IPv4-mapped IPv6 bypasses the trust-subnet computation. ' +
      'services/gymtrack-mcp sets `trust proxy` and rate-limits the OAuth write surface on ' +
      'req.ip, so the per-IP limit was bypassable with `X-Forwarded-For: ::ffff:<v4>`. ' +
      'Pinned to >=2.0.8 through an npm overrides entry (express pins ~2.0.7).',
  },
  'body-parser': {
    advisories: [
      'https://github.com/advisories/GHSA-v422-hmwv-36x6',
      'https://github.com/advisories/GHSA-27r3-jxmh-p828',
    ],
    rationale:
      'GHSA-v422-hmwv-36x6 (an invalid `limit` silently disables size enforcement) and ' +
      'GHSA-27r3-jxmh-p828 (DoS via trailing bytes after a compressed request body). Reached ' +
      'through express in every shipped service. Pinned to >=1.20.9, and every Express service ' +
      'now asserts an explicit, valid body-parser limit.',
  },
  dompurify: {
    advisories: [
      'https://github.com/advisories/GHSA-55q2-fjhq-7xh7',
      'https://github.com/advisories/GHSA-c2j3-45gr-mqc4',
      'https://github.com/advisories/GHSA-hrxw-jjj6-2g2j',
    ],
    rationale:
      'GHSA-55q2-fjhq-7xh7 (IN_PLACE hook removal leaves a detached subtree executable), ' +
      'GHSA-c2j3-45gr-mqc4 (CUSTOM_ELEMENT_HANDLING bypasses afterSanitizeElements) and ' +
      'GHSA-hrxw-jjj6-2g2j (SAFE_FOR_TEMPLATES bypass). apps/tasks renders user-authored ' +
      'markdown through DOMPurify. Pinned to >=3.4.19 with a regression test for the named shapes.',
  },
  zod: {
    advisories: ['https://github.com/advisories/GHSA-mrhx-c7xc-m3w5'],
    severity: 'high',
    rationale:
      'GHSA-mrhx-c7xc-m3w5: memory exhaustion while validating oversized constrained collections. ' +
      'The advisory range is <4.6.6 and zod published no 3.x backport, so the only closure was the ' +
      'zod 3 -> 4 migration: services/tasks-api and services/content-scheduler-api now run zod ' +
      '4.6.7. zod is used in both services only for env-schema parsing (src/config/env.ts), so the ' +
      'migration changes no request contract.',
  },
};

/**
 * In-scope findings that are NOT fixed by this change, with the decision and
 * the written rationale the policy requires. Every entry is a real acceptance:
 * what the exposure is, why it is accepted now, and what closes it.
 */
const ACCEPTED = {
  '@opentelemetry/propagator-jaeger': {
    requestPath: true,
    rationale:
      'GHSA-45rx-2jwx-cxfr: DoS in JaegerPropagator via an unhandled exception on a malformed ' +
      'header. The header is request input, so this IS on a request path. ACCEPTED pending the ' +
      '@opentelemetry/sdk-node 0.303.0 upgrade (the only release that carries the fix): the fix ' +
      'version of @opentelemetry/propagator-jaeger is >=2.9.0, which pulls a second ' +
      '@opentelemetry/core into the tree and would desynchronise the SDK context from the ' +
      'propagator, so it is not safe as a standalone pin. Owner: Rowan.',
  },
  '@opentelemetry/sdk-node': {
    requestPath: true,
    rationale:
      'GHSA-45rx-2jwx-cxfr is reported against @opentelemetry/propagator-jaeger, which sdk-node ' +
      'pulls in. sdk-node itself only ships a 0.303.0 fix, which is a major jump for the four ' +
      'services. ACCEPTED pending that upgrade, tracked as its own slice. Owner: Rowan.',
  },
  'react-router': {
    requestPath: true,
    rationale:
      'GHSA-wrjc-x8rr-h8h6 / GHSA-337j-9hxr-rhxg / GHSA-7m2v-44vx-v55w / GHSA-x8j4-g9rr-8j87: ' +
      'open redirect and polynomial-time ReDoS in matchPath/matchRoutes. Reached through ' +
      'react-router-dom in the shipped apps/gymtrack web app. The fixed line is 7.18.x, a major ' +
      'upgrade from the pinned 6.30.4. ACCEPTED pending that upgrade. Owner: Rowan.',
  },
  'cross-spawn': {
    requestPath: false,
    rationale:
      'GHSA-ghv9-86vm-4v8m: command injection on Windows when spawning batch files, and ' +
      'GHSA-w3gc-668g-rf8f: command injection on Windows via a non-plain program name. The ' +
      'advisory is Windows-only and this platform deploys Linux; the package is reached through ' +
      'the glob/child-process tooling tree, not a request path. ACCEPTED: not exploitable on the ' +
      'deploy target.',
  },
  '@grpc/grpc-js': {
    requestPath: false,
    rationale:
      'GHSA-m9gg-hp2v-232j / GHSA-f596-whhp-79r4: certificate authorisation and error-message ' +
      'disclosure in the gRPC server. Reached only through the OpenTelemetry gRPC exporters, ' +
      'which the services initialise at process start and never expose to request input. ' +
      'ACCEPTED: no request path reaches the gRPC server surface.',
  },
  'brace-expansion': {
    requestPath: false,
    rationale:
      'GHSA-3jxr-9vmj-r5cp and siblings: exponential/quadratic expansion DoS in glob patterns. ' +
      'Reached through the glob/child-process tooling tree used by build and release tooling, ' +
      'where the pattern comes from configuration, not from request input. ACCEPTED.',
  },
  'fast-uri': {
    requestPath: false,
    rationale:
      'GHSA-v2hh-gcrm-f6hx and siblings: host confusion and SSRF in URI parsing. Reached ' +
      'through ajv URI validation in apps/website, where the URI comes from the schema ' +
      '(configuration), not from a request. ACCEPTED pending the ajv upgrade.',
  },
};

/**
 * The gate's decision rule for one CURRENT in-scope critical/high finding.
 *
 * Policy rule 4: an actionable critical/high must carry a DECISION — it is
 * either `fixed` (closed by a pin) or `accepted` with a written rationale.
 *
 * The rule is deliberately strict about a baseline entry that was classified
 * rather than decided. `triaged` and `not-actionable` are classifications that
 * only ever applied while a finding was moderate, or out of any shipped
 * closure; if such a finding later escalates to critical/high, or moves into
 * a shipped closure, it has become actionable and must be re-decided. Treating
 * the old classification as a decision let an escalating finding pass the
 * gate silently.
 *
 * @param {object|null} known the baseline entry for this package, or null
 * @param {object} finding the current finding
 * @returns {string|null} the failure message, or null when the finding is OK
 */
export function evaluateBaselineDecision(known, finding) {
  if (!known) {
    return (
      `NEW in-scope ${finding.severity} finding: ${finding.package} ` +
      `(closure: ${finding.closure}, reachable from ${finding.reachableFrom.join(', ') || 'unknown'})`
    );
  }
  if (known.decision === 'fixed') {
    return (
      `${finding.package} was decided fixed but is present again ` +
      `(closure: ${finding.closure}) — the fix regressed`
    );
  }
  if (known.decision !== 'accepted') {
    return (
      `${finding.package} is in scope (${finding.closure}, ${finding.severity}) but its baseline ` +
      `decision is '${known.decision || 'none'}' — an in-scope critical/high must be recorded as ` +
      'fixed or accepted with a written rationale'
    );
  }
  if (!known.rationale) {
    return (
      `${finding.package} is in scope (${finding.closure}, ${finding.severity}) and accepted, but ` +
      'the acceptance carries no written rationale'
    );
  }
  return null;
}

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Run `npm audit --omit=dev --json` and return the parsed report. */
function runAudit() {
  let stdout;
  try {
    stdout = execFileSync('npm', ['audit', '--omit=dev', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // npm audit exits non-zero whenever findings exist; the report is on stdout.
    if (error.stdout) stdout = error.stdout;
    else fail(`npm audit could not be run: ${error.message}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    fail('npm audit did not return JSON');
  }
}

/**
 * Resolve `dependencyName` as required from the package living at `fromPath`,
 * using node's resolution order inside the lockfile.
 */
function resolveDependency(lockPackages, fromPath, dependencyName) {
  const segments = fromPath === '' ? [] : fromPath.split('/');
  for (let end = segments.length; end >= 0; end -= 1) {
    const prefix = segments.slice(0, end);
    const candidate = [...prefix, 'node_modules', dependencyName].join('/');
    if (lockPackages[candidate]) return candidate;
  }
  return null;
}

/**
 * Walk the production closure (`dependencies` + `optionalDependencies` only —
 * devDependencies are build tooling) of every shipped root.
 *
 * @returns {Map<string, string[]>} package name -> sorted list of root paths
 */
function productionClosures(lockPackages) {
  const closures = new Map();

  for (const root of [...SERVER_ROOTS, ...WEB_ROOTS, ...MOBILE_ROOTS]) {
    const rootEntry = lockPackages[root];
    if (!rootEntry) fail(`workspace ${root} is missing from package-lock.json`);

    const seen = new Set();
    const queue = [root];
    seen.add(root);

    while (queue.length > 0) {
      const current = queue.shift();
      const entry = lockPackages[current];
      if (!entry) continue;

      const deps = { ...(entry.dependencies || {}), ...(entry.optionalDependencies || {}) };
      for (const name of Object.keys(deps)) {
        const resolvedPath = resolveDependency(lockPackages, current, name);
        if (!resolvedPath) continue;

        const resolvedEntry = lockPackages[resolvedPath];
        const packageName = resolvedEntry?.name || name;
        if (!closures.has(packageName)) closures.set(packageName, []);
        if (!closures.get(packageName).includes(root)) closures.get(packageName).push(root);

        if (!seen.has(resolvedPath)) {
          seen.add(resolvedPath);
          // A `link: true` entry points at a workspace; follow it.
          if (resolvedEntry?.link && resolvedEntry?.resolved) {
            const linked = resolvedEntry.resolved;
            if (lockPackages[linked]) queue.push(linked);
          } else {
            queue.push(resolvedPath);
          }
        }
      }
    }
  }

  return closures;
}

/** Bucket a finding by the roots it is reachable from. */
function closureBucket(roots) {
  if (roots.some((r) => SERVER_ROOTS.includes(r))) return 'server-closure';
  if (roots.some((r) => WEB_ROOTS.includes(r))) return 'web-closure';
  if (roots.length > 0) return 'mobile-bundle';
  return 'not-in-shipped-closure';
}

function collectFindings(audit) {
  const vulnerabilities = audit.vulnerabilities || {};
  const findings = [];
  for (const [name, entry] of Object.entries(vulnerabilities)) {
    const advisories = (entry.via || [])
      .filter((via) => typeof via === 'object' && via.url)
      .map((via) => ({ url: via.url, title: via.title, severity: via.severity, range: via.range }));
    findings.push({
      package: name,
      severity: entry.severity,
      isDirect: Boolean(entry.isDirect),
      advisories,
    });
  }
  return findings.sort((a, b) => a.package.localeCompare(b.package));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const lockPath = join(ROOT, 'package-lock.json');
  if (!existsSync(lockPath)) fail('package-lock.json is missing');

  const lock = readJson(lockPath);
  const lockPackages = lock.packages || {};
  const closures = productionClosures(lockPackages);
  const audit = runAudit();
  const findings = collectFindings(audit);

  const current = new Map();
  for (const finding of findings) {
    const roots = (closures.get(finding.package) || []).slice().sort();
    const bucket = closureBucket(roots);
    const accepted = ACCEPTED[finding.package];
    const onRequestPath = REQUEST_PATH.has(finding.package) || Boolean(accepted?.requestPath);

    let decision = 'not-actionable';
    let rationale = null;
    const inShippedClosure = bucket === 'server-closure' || bucket === 'web-closure';
    if (accepted) {
      decision = 'accepted';
      rationale = accepted.rationale;
    } else if (inShippedClosure && (finding.severity === 'critical' || finding.severity === 'high')) {
      // An in-scope critical/high finding with no recorded decision. The gate
      // fails on these: the policy requires an explicit fix or an explicit
      // acceptance with a written rationale.
      decision = 'open';
      rationale = null;
    } else if (inShippedClosure) {
      decision = 'triaged';
      rationale =
        'In the production closure of a shipped workspace, but no request path in the shipped ' +
        'code reaches this package\'s parsing surface. Moderate severity, so it is recorded ' +
        'rather than gated.';
    } else {
      decision = 'not-actionable';
      rationale =
        bucket === 'mobile-bundle'
          ? 'Only in the Expo mobile app\'s dependency closure (apps/budget-mobile). The advisory ' +
            'is build tooling or browser-side, not a server request path.'
          : 'Reachable only through devDependencies / build tooling; not in any shipped closure.';
    }

    current.set(finding.package, {
      package: finding.package,
      severity: finding.severity,
      isDirect: finding.isDirect,
      closure: bucket,
      onRequestPath: bucket === 'server-closure' || bucket === 'web-closure' ? onRequestPath : false,
      decision,
      reachableFrom: roots,
      advisories: finding.advisories.map((a) => a.url),
      rationale,
    });
  }

  // Findings this change closed: they are gone from the audit, but they stay in
  // the record so the next audit is a diff of reachable findings.
  for (const [name, entry] of Object.entries(FIXED)) {
    if (current.has(name)) continue;
    const roots = (closures.get(name) || []).slice().sort();
    current.set(name, {
      package: name,
      // The advisory's own severity, so the record does not inflate a closed
      // finding into a critical one.
      severity: entry.severity || 'critical',
      isDirect: false,
      closure: closureBucket(roots),
      onRequestPath: true,
      decision: 'fixed',
      reachableFrom: roots,
      advisories: entry.advisories,
      rationale: entry.rationale,
    });
  }

  const all = Array.from(current.values()).sort((a, b) => a.package.localeCompare(b.package));
  const inScope = all.filter(
    (f) =>
      (f.closure === 'server-closure' || f.closure === 'web-closure') &&
      (f.severity === 'critical' || f.severity === 'high'),
  );

  const report = {
    generatedAt: new Date().toISOString(),
    lockfileVersion: lock.lockfileVersion,
    auditTotals: audit.metadata?.vulnerabilities || null,
    counts: {
      productionFindings: findings.length,
      recordedFindings: all.length,
      inScopeCriticalHigh: inScope.length,
    },
    serverRoots: SERVER_ROOTS,
    webRoots: WEB_ROOTS,
    mobileRoots: MOBILE_ROOTS,
    findings: all,
  };

  if (args.has('--write-baseline')) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`baseline written: ${BASELINE_PATH}\n`);
    return 0;
  }

  if (args.has('--report')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  // Gate mode.
  if (!existsSync(BASELINE_PATH)) {
    fail('the baseline is missing; run with --write-baseline to create it');
  }
  const baseline = readJson(BASELINE_PATH);
  const baselineByPackage = new Map((baseline.findings || []).map((f) => [f.package, f]));

  const failures = [];
  const auditPresent = new Set(findings.map((f) => f.package));
  for (const finding of inScope.filter((f) => auditPresent.has(f.package))) {
    const known = baselineByPackage.get(finding.package);
    const failure = evaluateBaselineDecision(known, finding);
    if (failure) failures.push(failure);
  }

  const resolved = (baseline.findings || [])
    .filter((f) => !current.has(f.package))
    .map((f) => f.package);
  if (resolved.length > 0) process.stdout.write(`resolved since the baseline: ${resolved.join(', ')}\n`);

  if (failures.length > 0) {
    process.stderr.write('production-dependency audit gate FAILED\n');
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    return 1;
  }

  process.stdout.write(
    `production-dependency audit gate passed: ${findings.length} production findings, ` +
      `${inScope.length} in-scope critical/high, all recorded with a decision\n`,
  );
  return 0;
}

// Run the gate only when this file is the entry point. The rule above is
// imported by scripts/test/production-dependency-audit-gate.test.mjs, which
// needs the decision logic without an `npm audit` network call.
const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main());
