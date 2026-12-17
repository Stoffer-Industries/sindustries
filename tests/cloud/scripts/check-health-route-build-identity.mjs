#!/usr/bin/env node
// check-health-route-build-identity.mjs — task 564fbe70 (Slice A) static
// guard.
//
// WHY THIS EXISTS
//
// The tasks-api service registered TWO health routes:
//
//   GET /health        -> { status, service, version: process.env.GIT_COMMIT_SHA ?? null }
//   GET /api/v1/health -> { status, version: 'v1' }            <- a CONSTANT
//
// The second one cannot tell a correct build from a stale one: it answers
// `{"status":"ok","version":"v1"}` on both. During the 2026-12-15 stale-image
// incident (`tasks-api-production-serving-stale-non-git-export-image-2026-12-15`)
// the live image carried no GIT_COMMIT_SHA, the root route said
// `"version": null`, and the route that WAS probed was the constant one. The
// incident was therefore filed with a claim that was wrong — "the health check
// carries no commit or sha field" — and a second agent reproducing the same
// probe reaches the same wrong conclusion.
//
// The route that lies is the one that answers 200. A missing route is loud; a
// constant route is not.
//
// WHAT IT CHECKS
//
// Every health route the tasks-api service exposes must report a version that
// is DERIVED FROM THE DEPLOYED BUILD (`process.env.GIT_COMMIT_SHA`, or an
// explicit `null`). Concretely: inside a health-scope source file, a
// `version:` property whose value is a STRING LITERAL is a violation — a
// literal is by definition a constant that no deploy can change.
//
// SCOPE
//
// `services/tasks-api/src/**`. A file is health-scope when its path names
// health, or when it registers a route whose path or handler names health.
// Files outside that scope are not scanned: a config file's `version: 'v2'`
// is a schema version, not a build identity, and flagging it would be noise
// that trains people to ignore this check.
//
// THE ALLOW-LIST
//
// `tests/cloud/known-constant-health-routes.json` keeps the check GREEN for
// a constant route that has not been fixed yet. An entry carries a
// `remove_by` date: once that date has passed the entry EXPIRES and the check
// fails, so the allow-list cannot silently become a permanent exemption. An
// entry that no longer matches any finding is ALSO a failure (kind:
// `stale-allow-list-entry`): the route it names is gone, so the exemption has
// to be deleted with it — an exemption that outlives its route is the same
// silent permanence the `remove_by` date exists to prevent.
//
// The list is EMPTY as of task 564fbe70 Slice B: the duplicate
// `/api/v1/health` route that answered a hardcoded `version: 'v1'` was
// deleted, so the service now exposes exactly one health route and it
// reports the deployed build identity.
//
// Pure Node, no deps. Exit 0 when clean, 1 on a violation, 2 on a usage error.
//
// Usage:
//   node tests/cloud/scripts/check-health-route-build-identity.mjs [<repo-root>] [--now=<iso>]
//
// Default repo-root: three parents up from this script.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { exit, stderr, stdout } from 'node:process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..', '..');

/** The service source tree this guard owns. */
export const TASKS_API_SRC = 'services/tasks-api/src';

/** The allow-list that keeps the guard green until the fix lands. */
export const ALLOW_LIST_PATH = 'tests/cloud/known-constant-health-routes.json';

/** A `version:` property whose value is a string literal. */
const CONSTANT_VERSION = /(?:^|[^A-Za-z0-9_])version\s*:\s*(['"])([^'"\n]*)\1/g;

/**
 * A route registration that names health, in its path or in its handler.
 *
 * NO `g` FLAG, ON PURPOSE. This pattern is used with `.test()` for a boolean
 * only, and `RegExp.prototype.test` on a global regex starts at `lastIndex` and
 * leaves it advanced after a match — `lastIndex` is module state, so it carries
 * across files in the `findFindings()` walk. A file scanned after one whose
 * registration matched late in its text was therefore tested from that offset,
 * and a registration sitting EARLIER in its text was never seen: exactly the
 * case this guard exists to catch (a new health route in a new file). `i` is
 * kept; `g` must not come back.
 */
const HEALTH_REGISTRATION =
  /\.\s*(?:get|post|put|patch|head|use|all)\s*\(([^)]*health[^)]*)\)/i;

/** A named function declaration — the symbol a finding is reported against. */
const FUNCTION_DECLARATION =
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/;

/** A named binding — the fallback symbol when no function encloses the finding. */
const BINDING_DECLARATION = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=/;

function isHealthScopeFile(repoRoot, file) {
  if (file.toLowerCase().includes('health')) return true;
  const text = readFileSync(join(repoRoot, file), 'utf8');
  return HEALTH_REGISTRATION.test(text);
}

function listSourceFiles(repoRoot, tree) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.ts')) continue;
      found.push(join(dir, entry.name));
    }
  };
  walk(join(repoRoot, tree));
  return found.map((path) => relative(repoRoot, path)).sort();
}

/**
 * Find every constant `version:` literal in one file's text.
 *
 * @param {string} text
 * @param {string} file repo-root-relative path, used in the report
 * @returns {Array<{file: string, line: number, symbol: string, constant: string, lineText: string}>}
 */
export function detectConstantVersions(text, file = '<source>') {
  const findings = [];
  const lines = String(text).split('\n');
  let functionSymbol = null;
  let bindingSymbol = null;

  lines.forEach((lineText, index) => {
    const fn = FUNCTION_DECLARATION.exec(lineText);
    if (fn) functionSymbol = fn[1];
    const binding = BINDING_DECLARATION.exec(lineText);
    if (binding) bindingSymbol = binding[1];

    CONSTANT_VERSION.lastIndex = 0;
    let match;
    while ((match = CONSTANT_VERSION.exec(lineText)) !== null) {
      findings.push({
        file,
        line: index + 1,
        symbol: functionSymbol ?? bindingSymbol ?? '<module scope>',
        constant: match[2],
        lineText: lineText.trim(),
      });
    }
  });

  return findings;
}

/**
 * Every constant-version health finding in the tasks-api service.
 *
 * @param {string} repoRoot
 * @returns {Array<{file: string, line: number, symbol: string, constant: string, lineText: string}>}
 */
export function findFindings(repoRoot) {
  const findings = [];
  for (const file of listSourceFiles(repoRoot, TASKS_API_SRC)) {
    if (!isHealthScopeFile(repoRoot, file)) continue;
    const text = readFileSync(join(repoRoot, file), 'utf8');
    findings.push(...detectConstantVersions(text, file));
  }
  return findings;
}

function readAllowList(repoRoot) {
  const path = join(repoRoot, ALLOW_LIST_PATH);
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${ALLOW_LIST_PATH} is not valid JSON: ${error.message}`);
  }
}

/**
 * Check the service against the guard.
 *
 * @param {string} repoRoot
 * @param {{now?: string}} [options]
 * @returns {{violations: Array<object>, notes: Array<string>}}
 */
export function checkRepo(repoRoot, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const allowList = readAllowList(repoRoot);
  const entries = Array.isArray(allowList?.entries) ? allowList.entries : [];
  const violations = [];
  const notes = [];

  if (!allowList) {
    violations.push({
      kind: 'missing-allow-list',
      message: `${ALLOW_LIST_PATH} is missing — the guard cannot prove its exemptions`,
    });
  }

  const findings = findFindings(repoRoot);
  const matched = new Set();

  for (const finding of findings) {
    const entry = entries.find(
      (candidate) =>
        candidate.file === finding.file &&
        candidate.symbol === finding.symbol &&
        candidate.constant === finding.constant,
    );

    if (!entry) {
      violations.push({
        kind: 'constant-version',
        ...finding,
        message:
          `${finding.file}:${finding.line} reports a constant version ${JSON.stringify(finding.constant)} ` +
          `in ${finding.symbol} — a health route must report the deployed build identity ` +
          '(process.env.GIT_COMMIT_SHA) or an explicit null',
      });
      continue;
    }

    matched.add(entry);

    const removeBy = entry.remove_by ? new Date(entry.remove_by) : null;
    if (!removeBy || Number.isNaN(removeBy.getTime())) {
      violations.push({
        kind: 'invalid-allow-list-entry',
        message:
          `${ALLOW_LIST_PATH}: the entry for ${finding.file} (${finding.symbol}) has no usable ` +
          '"remove_by" date — an exemption without a live expiry is a permanent exemption',
      });
      continue;
    }

    if (now.getTime() > removeBy.getTime()) {
      violations.push({
        kind: 'expired-allow-list-entry',
        ...finding,
        message:
          `${ALLOW_LIST_PATH}: the exemption for ${finding.file} (${finding.symbol}) expired at ` +
          `${entry.remove_by} and the constant version is still there — delete the route or renew ` +
          'the exemption with a real date',
      });
      continue;
    }

    notes.push(
      `${ALLOW_LIST_PATH}: ${finding.file}:${finding.line} is allow-listed until ${entry.remove_by} ` +
        `(${entry.taskId ?? 'no task id'})`,
    );
  }

  for (const entry of entries) {
    if (matched.has(entry)) continue;
    violations.push({
      kind: 'stale-allow-list-entry',
      message:
        `${ALLOW_LIST_PATH}: the entry for ${entry.file} (${entry.symbol}) no longer matches any ` +
        'constant version — delete it, so the exemption does not outlive the route it names',
    });
  }

  return { violations, notes };
}

function parseArgs(argv) {
  const args = argv.slice(2).filter((arg) => arg !== '--');
  let repoRoot = null;
  let now = null;
  for (const arg of args) {
    if (arg.startsWith('--now=')) {
      now = arg.slice('--now='.length);
      continue;
    }
    if (repoRoot) return { usage: true };
    repoRoot = arg;
  }
  return { usage: false, repoRoot: repoRoot ? resolve(repoRoot) : DEFAULT_REPO_ROOT, now };
}

export async function main(argv = process.argv) {
  const { usage, repoRoot, now } = parseArgs(argv);

  if (usage) {
    stdout.write(
      'Usage: node tests/cloud/scripts/check-health-route-build-identity.mjs [<repo-root>] [--now=<iso>]\n',
    );
    return 2;
  }

  if (!statSync(repoRoot).isDirectory()) {
    stderr.write(`[check-health-route-build-identity] ${repoRoot} is not a directory\n`);
    return 2;
  }

  const { violations, notes } = checkRepo(repoRoot, { now });

  for (const note of notes) stdout.write(`[check-health-route-build-identity] NOTE ${note}\n`);

  if (violations.length > 0) {
    stderr.write('[check-health-route-build-identity] FAILED\n');
    for (const violation of violations) stderr.write(`  - ${violation.message}\n`);
    stderr.write(
      '    a health route that reports a constant version answers 200 on a stale build, which is ' +
        'how the 2026-12-15 stale-image incident was filed with a claim that was wrong.\n',
    );
    return 1;
  }

  stdout.write(
    '[check-health-route-build-identity] OK — every tasks-api health route reports the deployed ' +
      'build identity (or an explicit null); no constant version survives.\n',
  );
  return 0;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const code = await main(process.argv);
  exit(code);
}
