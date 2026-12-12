#!/usr/bin/env node
// scripts/check-no-unqualified-raw-relation.mjs
//
// Repo lint: fail if any raw SQL under the three platform services' source
// trees names a quoted relation WITHOUT a schema qualifier.
//
// WHY THIS EXISTS (task bd3fafe0, 2026-12-12)
// -------------------------------------------
// `GET /api/v1/feature-task-analytics/weekly` returned HTTP 500 in production
// from 2026-12-12T04:12:25Z: Postgres `42P01 relation "FeatureTaskAnalyticsEvent"
// does not exist`. The table was NOT missing — the migration was applied. The
// raw query named the relation UNQUALIFIED, and an unqualified relation name is
// resolved through the Postgres SESSION `search_path`. The DSN's `?schema=tasks_api`
// tells PRISMA which schema to qualify its own model queries with; it does NOT
// set the session `search_path`. Production's session path is `"$user", public`.
//
// The same defect class shipped and survived ten hours earlier in the day
// (task e8427ad2, `"TaskComment"`), and again on the trigger function
// (task f6131c8e). Every one of those was invisible to the unit suite, which
// mocks the Prisma client, and to local/CI sessions, which resolve the
// unqualified name happily. The class of defect needs a detector, not another
// incident.
//
// WHAT THIS DETECTS
// -----------------
// The exact shape the task's audit command uses:
//
//   git grep -nE '(FROM|JOIN) "[A-Z][A-Za-z]+"'
//
// i.e. `FROM "X"` / `JOIN "X"` where `X` is a quoted, capitalised identifier
// with no schema prefix. Schema-qualified names (`"tasks_api"."TaskComment"`)
// are NOT flagged — they are the correct form.
//
// KNOWN BOUNDARY (deliberate, pinned by this script's own tests)
// --------------------------------------------------------------
// This is a lint for the shape that actually broke, not a SQL parser. It does
// not parse `INSERT INTO`/`UPDATE` targets, lowercase or backticked relation
// names, or SQL assembled at runtime from string concatenation. Widening the
// rule is a follow-up if a real offender of another shape appears; the AC3
// contract is "the next one of THIS class cannot land silently".
//
// Usage:
//   node scripts/check-no-unqualified-raw-relation.mjs           # scan the default roots
//   node scripts/check-no-unqualified-raw-relation.mjs path ...   # scan custom roots
//
// Exit codes:
//   0 — no offenders
//   1 — at least one unqualified quoted relation found
//   2 — invocation / IO error

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The three platform services whose raw SQL runs against the shared Tasks
// database. Scoped to `src/**` so generated Prisma client code — which is
// generated, not authored — is never scanned.
const DEFAULT_ROOTS = [
  'services/tasks-api/src',
  'services/budget-api/src',
  'services/content-scheduler-api/src'
];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'generated',
  'coverage',
  '.git',
  '__pycache__'
]);

const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);

// FROM "X" / JOIN "X" — a quoted, capitalised relation with no schema prefix.
// The relation name must start with an upper-case letter: that is the shape
// of a Prisma model table, and it keeps the rule from firing on lower-case
// identifiers that happen to be schema-qualified.
const RELATION_PATTERN = /\b(?:FROM|JOIN)\s+"([A-Z][A-Za-z0-9_$]*)"/g;

/**
 * Remove comments so a table name mentioned in a comment is never an
 * offender. Line numbers are preserved: block comments keep their newlines,
 * and a line comment is removed to end-of-line only.
 */
export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * Find unqualified quoted relation names in one source file.
 *
 * @param {string} source
 * @returns {{line: number, relation: string, text: string}[]}
 */
export function findUnqualifiedRelations(source) {
  const clean = stripComments(source);
  const offenders = [];

  for (const match of clean.matchAll(RELATION_PATTERN)) {
    const text = match[0];
    const start = match.index;
    const end = start + text.length;

    const before = clean.slice(0, start).replace(/\s+$/, '');
    const after = clean.slice(end).replace(/^\s+/, '');

    // `alias."Relation"` — the relation is qualified by an alias, not a schema.
    if (before.endsWith('.')) continue;
    // `"schema"."Relation"` — the correct, schema-qualified form.
    if (after.startsWith('."')) continue;

    const line = clean.slice(0, start).split('\n').length;
    offenders.push({ line, relation: match[1], text: text.trim() });
  }

  return offenders;
}

function* walk(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    const code = error && error.code;
    if (code === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SCANNED_EXTENSIONS.has(extname(entry.name))) continue;
    yield full;
  }
}

/**
 * Scan every source file under the given roots.
 *
 * @param {string[]} roots absolute paths
 * @returns {{file: string, line: number, relation: string, text: string}[]}
 */
export function scanRoots(roots) {
  const offenders = [];
  for (const root of roots) {
    for (const file of walk(root)) {
      const source = readFileSync(file, 'utf8');
      for (const offender of findUnqualifiedRelations(source)) {
        offenders.push({ file: relative(process.cwd(), file), ...offender });
      }
    }
  }
  return offenders;
}

function main(argv) {
  const roots = argv.length > 0 ? argv : DEFAULT_ROOTS;

  let offenders;
  try {
    offenders = scanRoots(roots.map((root) => resolve(process.cwd(), root)));
  } catch (error) {
    process.stderr.write(
      `check-no-unqualified-raw-relation: could not scan the requested roots: ${error && error.message}\n`
    );
    return 2;
  }

  if (offenders.length === 0) {
    process.stdout.write(
      `check-no-unqualified-raw-relation: no unqualified quoted relations in ${roots.join(', ')}\n`
    );
    return 0;
  }

  for (const offender of offenders) {
    process.stderr.write(
      `${offender.file}:${offender.line}: unqualified relation "${offender.relation}" — ` +
        'qualify it with the schema Prisma uses (e.g. "tasks_api"."' +
        `${offender.relation}")\n`
    );
  }
  process.stderr.write(
    `check-no-unqualified-raw-relation: ${offenders.length} unqualified quoted relation(s) found\n`
  );
  return 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
