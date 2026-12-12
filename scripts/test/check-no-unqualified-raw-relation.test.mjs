// scripts/test/check-no-unqualified-raw-relation.test.mjs
//
// Unit tests for scripts/check-no-unqualified-raw-relation.mjs. Run with:
//   node --test scripts/test/check-no-unqualified-raw-relation.test.mjs
//
// WHY THESE TESTS EXIST
// ---------------------
// A detector that cannot fail is not a detector. Task `bd3fafe0` shipped a
// production 500 because an unqualified relation name in raw SQL was invisible
// to every test — and the same class had already shipped and survived ten
// hours earlier the same day (`e8427ad2`, `"TaskComment"`). So the rule and
// its allow-list are pinned here, including the case where the detector
// MUST go red.
//
// Each test creates an isolated temp directory, drops a synthetic source tree
// into it, then invokes the lint script with that directory as the cwd and a
// positional root argument. The tests are therefore independent of the repo's
// actual contents.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = new URL('../check-no-unqualified-raw-relation.mjs', import.meta.url).pathname;

function runScript(args, cwd) {
  return spawnSync('node', [SCRIPT, ...args], { cwd, encoding: 'utf8' });
}

function makeTree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'unqual-rel-'));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('passes when no raw SQL names a quoted relation', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/ok.ts': [
      'export const q = (schema) => `SELECT 1 FROM ${schema}.anything`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 0, `expected exit 0\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /no unqualified quoted relations/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails on an unqualified quoted relation with file:line diagnostic', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/bad.ts': [
      'const sql = `',
      '  SELECT 1',
      '  FROM (VALUES (1)) AS b(i)',
      '  LEFT JOIN "FeatureTaskAnalyticsEvent" e',
      '`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /services\/tasks-api\/src\/lib\/bad\.ts:4/);
    assert.match(r.stderr, /FeatureTaskAnalyticsEvent/);
    assert.match(r.stderr, /unqualified quoted relation/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not flag a schema-qualified relation', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/qualified.ts': [
      'const sql = `',
      '  SELECT 1',
      '  FROM "tasks_api"."TaskComment" c',
      '`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 0, `expected exit 0\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not flag a relation mentioned in a comment', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/commented.ts': [
      '// The old query said LEFT JOIN "FeatureTaskAnalyticsEvent" e — unqualified.',
      '/*',
      ' * Also: FROM "TaskComment" c',
      ' */',
      'const sql = `SELECT 1`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 0, `expected exit 0\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not flag a lower-case identifier or a non-relation quoted name', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/other.ts': [
      'const sql = `',
      '  SELECT 1',
      '  FROM "task_comment" c',
      '  JOIN "$user" u ON true',
      '`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 0, `expected exit 0\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flags a JOIN as well as a FROM', () => {
  const dir = makeTree({
    'services/tasks-api/src/lib/joined.ts': [
      'const sql = `',
      '  SELECT 1',
      '  FROM b',
      '  JOIN "TaskComment" c ON true',
      '`;',
      ''
    ].join('\n')
  });
  try {
    const r = runScript(['services/tasks-api/src'], dir);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /TaskComment/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the detector can fail: a seeded offender is reported by the exported rule', async () => {
  // Direct assertion on the exported rule, so the detector's ability to go
  // red is pinned independently of the CLI's exit code.
  const { findUnqualifiedRelations } = await import('../check-no-unqualified-raw-relation.mjs');

  const offenders = findUnqualifiedRelations('SELECT 1 FROM "FeatureTaskAnalyticsEvent" e\n');
  assert.equal(offenders.length, 1, 'the seeded offender must be detected');
  assert.equal(offenders[0].relation, 'FeatureTaskAnalyticsEvent');
  assert.equal(offenders[0].line, 1);

  assert.deepEqual(findUnqualifiedRelations('SELECT 1 FROM "tasks_api"."TaskComment" c\n'), []);
});
