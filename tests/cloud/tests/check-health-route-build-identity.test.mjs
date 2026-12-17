#!/usr/bin/env node
// check-health-route-build-identity.test.mjs — task 564fbe70 (Slice A)
// sentinel tests for the tasks-api health-route build-identity guard.
//
// The checker (tests/cloud/scripts/check-health-route-build-identity.mjs)
// decides whether a tasks-api health route reports the deployed build identity
// or a constant that no deploy can change.
//
// A gate that cannot go red asserts nothing, so every case below is a
// SENTINEL: a passing artifact with exactly ONE fact changed, and the
// assertion that the checker notices.
//
//   1. A health route reporting GIT_COMMIT_SHA passes.
//   2. A health route reporting a constant string fails.
//   3. A health route reporting an explicit null passes.
//   4. A constant version outside health scope is not this check's business.
//   5. A file that REGISTERS a health route is in scope even without health
//      in its path.
//   6. An allow-listed constant is allowed while its remove_by is in the
//      future.
//   7. The same entry fails once remove_by has passed.
//   8. An allow-list entry with no usable remove_by fails.
//   9. An allow-list entry that matches nothing is stale and fails.
//  10. The real repository tree is clean.
//  11. The real tree exposes NO constant-version route and holds NO
//      exemption (after Slice B), and the guard is still armed.
//  12. The CLI exits 0 on the real tree and 1 on a dirty one.
//  13. A health registration in a LATER file is still in scope when it sits
//      EARLIER in that file's text (the scope detector must not carry state
//      from one file to the next).
//
// Run with: node --test tests/cloud/tests/check-health-route-build-identity.test.mjs

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';

import {
  ALLOW_LIST_PATH,
  checkRepo,
  detectConstantVersions,
  findFindings,
} from '../scripts/check-health-route-build-identity.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CHECKER = join(REPO_ROOT, 'tests/cloud/scripts/check-health-route-build-identity.mjs');

/** Build a synthetic repository tree and return its root. */
function treeWith(files) {
  const root = join(tmpdir(), `health-route-check-${Math.random().toString(36).slice(2)}`);
  for (const [relPath, contents] of Object.entries(files)) {
    const target = join(root, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return root;
}

const HEALTH_FILE = 'services/tasks-api/src/routes/health.ts';

const ALLOW_LIST = {
  version: 1,
  entries: [
    {
      file: HEALTH_FILE,
      symbol: 'createHealthRouter',
      constant: 'v1',
      route: '/api/v1/health',
      taskId: 'test',
      remove_by: '2026-12-17T08:00:00Z',
      reason: 'sentinel',
    },
  ],
};

function allowListFile(entries) {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

test('a health route reporting GIT_COMMIT_SHA passes', () => {
  const findings = detectConstantVersions(
    [
      'export function createHealthHandler() {',
      "  return () => ({ version: process.env.GIT_COMMIT_SHA ?? null });",
      '}',
    ].join('\n'),
    HEALTH_FILE,
  );
  assert.deepEqual(findings, []);
});

test('a health route reporting a constant string fails', () => {
  const findings = detectConstantVersions(
    [
      'export function createHealthRouter() {',
      "  router.get('/health', createHealthHandler(checkDatabase, () => ({ version: 'v1' })));",
      '}',
    ].join('\n'),
    HEALTH_FILE,
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].constant, 'v1');
  assert.equal(findings[0].symbol, 'createHealthRouter');
  assert.equal(findings[0].line, 2);
});

test('a health route reporting an explicit null passes', () => {
  const findings = detectConstantVersions(
    ['const body = { status: "ok", version: null };'].join('\n'),
    HEALTH_FILE,
  );
  assert.deepEqual(findings, []);
});

test('a constant version outside health scope is not this check’s business', () => {
  const root = treeWith({
    'services/tasks-api/src/config/featureFlags.ts':
      "export const flags = { schema: 'v2' };\nexport const VERSION = 'v2';\n",
    'services/tasks-api/src/config/featureFlags.ts.version':
      "export const flags = { version: 'v2' };\n",
  });
  assert.deepEqual(findFindings(root), []);
});

test('a file that registers a health route is in scope even without health in its path', () => {
  const root = treeWith({
    'services/tasks-api/src/app.ts':
      [
        "app.get('/health', createHealthHandler(checkDatabase, () => ({",
        "  version: 'v9',",
        '})));',
      ].join('\n'),
  });
  const findings = findFindings(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].constant, 'v9');
  assert.equal(findings[0].file, 'services/tasks-api/src/app.ts');
});

test('an allow-listed constant is allowed while its remove_by is in the future', () => {
  const root = treeWith({
    [HEALTH_FILE]: "export function createHealthRouter() {\n  return { version: 'v1' };\n}\n",
    [ALLOW_LIST_PATH]: allowListFile(ALLOW_LIST.entries),
  });
  const { violations, notes } = checkRepo(root, { now: '2026-12-16T00:00:00Z' });
  assert.deepEqual(violations, []);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /allow-listed until 2026-12-17T08:00:00Z/);
});

test('the same entry fails once remove_by has passed', () => {
  const root = treeWith({
    [HEALTH_FILE]: "export function createHealthRouter() {\n  return { version: 'v1' };\n}\n",
    [ALLOW_LIST_PATH]: allowListFile(ALLOW_LIST.entries),
  });
  const { violations } = checkRepo(root, { now: '2026-12-18T00:00:00Z' });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, 'expired-allow-list-entry');
});

test('an allow-list entry with no usable remove_by fails', () => {
  const root = treeWith({
    [HEALTH_FILE]: "export function createHealthRouter() {\n  return { version: 'v1' };\n}\n",
    [ALLOW_LIST_PATH]: allowListFile([
      { file: HEALTH_FILE, symbol: 'createHealthRouter', constant: 'v1', taskId: 'test' },
    ]),
  });
  const { violations } = checkRepo(root, { now: '2026-12-16T00:00:00Z' });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, 'invalid-allow-list-entry');
});

test('an allow-list entry that matches nothing is stale and fails', () => {
  const root = treeWith({
    [HEALTH_FILE]:
      "export function createHealthRouter() {\n  return { version: process.env.GIT_COMMIT_SHA ?? null };\n}\n",
    [ALLOW_LIST_PATH]: allowListFile(ALLOW_LIST.entries),
  });
  const { violations } = checkRepo(root, { now: '2026-12-16T00:00:00Z' });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, 'stale-allow-list-entry');
});

test('the real repository tree is clean', () => {
  const { violations } = checkRepo(REPO_ROOT);
  assert.deepEqual(
    violations,
    [],
    `the guard is red on the real tree:\n${violations.map((v) => `  - ${v.message}`).join('\n')}`,
  );
});

test('the real tree exposes no constant-version health route and holds no exemption (564fbe70 Slice B)', () => {
  // Slice B deleted the duplicate `/api/v1/health` route, so the service
  // exposes exactly ONE health route and it reports the deployed build
  // identity. The allow-list is EMPTY: there is nothing left to exempt, and
  // an exemption that outlives the route it names is the same permanent
  // exemption the `remove_by` date existed to prevent.
  const findings = findFindings(REPO_ROOT);
  assert.deepEqual(findings, [], 'the service must expose no constant-version health route');

  const allowList = JSON.parse(readFileSync(join(REPO_ROOT, ALLOW_LIST_PATH), 'utf8'));
  assert.deepEqual(allowList.entries, [], 'no exemption may outlive the route it names');

  // The guard is still ARMED: a constant route that comes back is a failure.
  const dirty = treeWith({
    [HEALTH_FILE]: "export function createHealthRouter() {\n  return { version: 'v1' };\n}\n",
  });
  const dirtyCheck = checkRepo(dirty);
  assert.ok(
    dirtyCheck.violations.some((violation) => violation.kind === 'constant-version'),
    'a constant route that comes back must be a violation',
  );
});

test('a health registration in a later file is still in scope when it sits earlier in its text', () => {
  // The scope detector used a /g regex with .test(), so `lastIndex` was module
  // state carried across files: a file scanned after one whose registration
  // matched LATE in its text was tested from that offset, and a registration
  // sitting EARLIER in its text was never seen — exactly the case this guard
  // exists to catch (a new health route in a new file). Two files, scanned in
  // name order, where the SECOND one's registration appears earlier in its
  // text than the FIRST one's.
  const filler = `// ${'a'.repeat(4000)}\n`;
  const root = treeWith({
    'services/tasks-api/src/a-registrar.ts': [
      filler,
      'export function createAlphaRouter(router) {',
      "  router.get('/health', createAlphaHandler(() => ({ version: 'vA' })));",
      '}',
    ].join('\n'),
    'services/tasks-api/src/b-registrar.ts': [
      'export function createBetaRouter(router) {',
      "  router.get('/health', createBetaHandler(() => ({ version: 'vB' })));",
      '}',
    ].join('\n'),
  });

  const findings = findFindings(root);
  assert.deepEqual(
    findings.map((finding) => finding.file).sort(),
    ['services/tasks-api/src/a-registrar.ts', 'services/tasks-api/src/b-registrar.ts'],
    'a health registration is in scope even when the previously scanned file matched later in its text',
  );
});

test('the CLI exits 0 on the real tree and 1 on a dirty one', async () => {
  const cleanRun = await execFileAsync('node', [CHECKER, REPO_ROOT]);
  assert.match(cleanRun.stdout, /\[check-health-route-build-identity\] OK/);

  const dirty = treeWith({
    [HEALTH_FILE]: "export function createHealthRouter() {\n  return { version: 'v1' };\n}\n",
  });
  await assert.rejects(
    () => execFileAsync('node', [CHECKER, dirty]),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /constant version "v1"/);
      return true;
    },
  );
});
