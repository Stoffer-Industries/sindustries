#!/usr/bin/env node
/**
 * Every shipped Express service must set an EXPLICIT, VALID body-parser limit.
 *
 * Task: 1cbf0b19-c17e-4c15-b2c1-26cec29e18d5 (AC4).
 *
 * GHSA-v422-hmwv-36x6: body-parser silently disables size enforcement when the
 * `limit` option is not a valid byte-size value. A service that passes an
 * undefined or malformed limit is therefore unbounded, and the version pin
 * alone does not close the path. This test reads each Express service's app
 * source and fails when a limit is missing, malformed, or has no valid
 * fallback — so a service added later without a limit fails the build.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVICES_DIR = join(ROOT, 'services');

/** body-parser accepts a number of bytes or a `bytes`-style string. */
const VALID_SIZE = /^\d+(\.\d+)?(b|kb|mb|gb)?$/i;

/** Find every Express service app entry point. */
function findExpressApps() {
  const apps = [];
  for (const service of readdirSync(SERVICES_DIR)) {
    const serviceDir = join(SERVICES_DIR, service);
    if (!statSync(serviceDir).isDirectory()) continue;
    for (const file of ['app.ts', 'app.js']) {
      const path = join(serviceDir, 'src', file);
      try {
        statSync(path);
      } catch {
        continue;
      }
      const source = readFileSync(path, 'utf8');
      if (source.includes('express.json(')) apps.push({ service, path, source });
    }
  }
  return apps;
}

/** Pull the options object of an `express.json({...})` call. */
function extractJsonOptions(source) {
  const start = source.indexOf('express.json(');
  assert.ok(start >= 0, 'express.json( call not found');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced express.json( options object');
}

/** Pull the value expression of the `limit:` option. */
function extractLimitExpression(options) {
  const match = options.match(/\blimit\s*:\s*([^,\n}]+)/);
  return match ? match[1].trim() : null;
}

/** A quoted literal, e.g. `'100kb'`. */
function literalOf(expression) {
  const match = expression.match(/^['"]([^'"]+)['"]$/);
  return match ? match[1] : null;
}

/** `process.env.NAME ?? '100kb'` — the fallback is the effective default. */
function envFallbackOf(expression) {
  const match = expression.match(
    /^process\.env\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*['"]([^'"]+)['"]$/,
  );
  return match ? { envVar: match[1], fallback: match[2] } : null;
}

/** `config.NAME` — the default lives in the service's env schema. */
function configReferenceOf(expression) {
  const match = expression.match(/^config\.([A-Z0-9_]+)$/);
  return match ? match[1] : null;
}

/** Find the declared default for an env var in a service's config source. */
function findEnvDefault(service, envVar) {
  const configDir = join(SERVICES_DIR, service, 'src', 'config');
  let files;
  try {
    files = readdirSync(configDir);
  } catch {
    return null;
  }
  for (const file of files) {
    if (!file.endsWith('.ts') && !file.endsWith('.js')) continue;
    const source = readFileSync(join(configDir, file), 'utf8');
    const pattern = new RegExp(
      `${envVar}\\s*:\\s*z\\.string\\(\\)(?:\\.default\\(\\s*['"]([^'"]+)['"]\\s*\\))?`,
    );
    const match = source.match(pattern);
    if (match) return match[1] ?? null;
  }
  return null;
}

test('every Express service sets an explicit, valid body-parser limit', () => {
  const apps = findExpressApps();
  assert.ok(apps.length > 0, 'no Express service app entry point was found');

  const problems = [];

  for (const app of apps) {
    const options = extractJsonOptions(app.source);
    const expression = extractLimitExpression(options);

    if (!expression) {
      problems.push(`${app.service}: express.json() has no limit option`);
      continue;
    }

    let effective = null;

    const literal = literalOf(expression);
    if (literal) {
      effective = literal;
    } else {
      const envFallback = envFallbackOf(expression);
      if (envFallback) {
        effective = envFallback.fallback;
      } else {
        const configRef = configReferenceOf(expression);
        if (configRef) {
          const declared = findEnvDefault(app.service, configRef);
          if (declared === null) {
            problems.push(
              `${app.service}: limit is ${expression} and ${configRef} has no default, ` +
                'so an unset environment variable disables size enforcement',
            );
            continue;
          }
          effective = declared;
        } else {
          problems.push(
            `${app.service}: limit expression "${expression}" is not a literal, an env ` +
              'fallback, or a config reference with a default',
          );
          continue;
        }
      }
    }

    if (!VALID_SIZE.test(effective)) {
      problems.push(
        `${app.service}: limit "${effective}" is not a valid byte size — body-parser ` +
          'silently disables size enforcement for an invalid limit',
      );
    }
  }

  assert.deepEqual(problems, [], problems.join('\n'));
});

test('the services covered by the limit test are the shipped Express services', () => {
  const apps = findExpressApps().map((app) => app.service).sort();
  assert.deepEqual(apps, [
    'budget-api',
    'content-scheduler-api',
    'gymtrack-mcp',
    'tasks-api',
  ]);
});
