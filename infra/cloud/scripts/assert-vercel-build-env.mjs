#!/usr/bin/env node
// assert-vercel-build-env.mjs — fail a frontend deploy when a required
// build-time env var is missing or empty in the env the Vercel CLI pulled.
//
// Why this exists: a Vite build compiles an EMPTY VITE_* value into the
// bundle without failing the build. The app then throws at module init
// ("VITE_CLERK_SIGN_IN_URL is required") and renders a blank page with
// HTTP 200, so the deploy job's smoke check (curl --fail on the candidate
// root) is satisfied by a broken build — the build went green and was
// promoted (task ddd2f57d, 2026-12-06).
//
// The required set is the app's own declaration: every key in the app's
// .env.example whose example value is EMPTY must be supplied by the
// environment. A var that ships a working example value (a localhost
// development default) is not required in a deploy.
//
// No value is read out or printed — only variable names.
//
// Usage:
//   node infra/cloud/scripts/assert-vercel-build-env.mjs \
//     --app-dir apps/mission-control \
//     --env-file .vercel/.env.production.local
//
// Exits 0 when every required var is present and non-empty, 1 otherwise.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Parse a dotenv file into a map of variable name -> value.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseDotenv(text) {
  const values = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    values.set(match[1], unquote(match[2]));
  }
  return values;
}

/**
 * The vars an app requires from the environment: every key in its
 * .env.example whose example value is empty. Those are the values the
 * example deliberately leaves to the operator, and an empty one compiles
 * into the bundle as an empty string.
 * @param {string} exampleText
 * @returns {string[]}
 */
export function requiredVarsFromExample(exampleText) {
  const required = [];
  for (const rawLine of exampleText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    if (unquote(match[2]) === '') required.push(match[1]);
  }
  return required;
}

/**
 * @param {{ appDir: string, envFile: string }} options
 * @returns {{ required: string[], missing: string[], empty: string[], ok: boolean }}
 */
export function assertRequiredEnv({ appDir, envFile }) {
  const example = readFileSync(resolve(appDir, '.env.example'), 'utf8');
  const required = requiredVarsFromExample(example);
  const pulled = parseDotenv(readFileSync(resolve(envFile), 'utf8'));
  const missing = [];
  const empty = [];
  for (const name of required) {
    if (!pulled.has(name)) {
      missing.push(name);
      continue;
    }
    if (pulled.get(name).trim() === '') empty.push(name);
  }
  return { required, missing, empty, ok: missing.length === 0 && empty.length === 0 };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--app-dir') result.appDir = argv[++index];
    else if (arg === '--env-file') result.envFile = argv[++index];
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!result.appDir) throw new Error('--app-dir is required');
  if (!result.envFile) throw new Error('--env-file is required');
  return result;
}

function main() {
  try {
    const { appDir, envFile } = parseArgs(process.argv.slice(2));
    const result = assertRequiredEnv({ appDir, envFile });
    if (!result.ok) {
      for (const name of result.missing) {
        process.stderr.write(`assert-vercel-build-env: ${name} is not set in ${envFile}\n`);
      }
      for (const name of result.empty) {
        process.stderr.write(`assert-vercel-build-env: ${name} is empty in ${envFile}\n`);
      }
      process.stderr.write(
        'assert-vercel-build-env: a Vite build compiles an empty build-time value into the bundle, ' +
          'and the app then throws at module init and renders a blank page with HTTP 200\n',
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `${JSON.stringify({ appDir, envFile, required: result.required.length })}\n`,
    );
  } catch (error) {
    process.stderr.write(`assert-vercel-build-env: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
