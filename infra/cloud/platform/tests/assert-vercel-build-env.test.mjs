import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const root = new URL('../../../..', import.meta.url).pathname;
const script = join(root, 'infra/cloud/scripts/assert-vercel-build-env.mjs');

const EXAMPLE = [
  'VITE_TASKS_API_BASE_URL=https://tasks-api.sindustries.co.nz/api/v1',
  'VITE_CLERK_PUBLISHABLE_KEY=',
  'VITE_CLERK_SIGN_IN_URL=',
  '',
].join('\n');

function makeTree({ example = EXAMPLE, env } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-build-env-'));
  mkdirSync(join(dir, 'apps/mission-control'), { recursive: true });
  mkdirSync(join(dir, '.vercel'), { recursive: true });
  writeFileSync(join(dir, 'apps/mission-control/.env.example'), example);
  writeFileSync(join(dir, '.vercel/.env.production.local'), env ?? '');
  return dir;
}

async function run(dir) {
  try {
    const { stdout } = await exec('node', [
      script,
      '--app-dir',
      join(dir, 'apps/mission-control'),
      '--env-file',
      join(dir, '.vercel/.env.production.local'),
    ]);
    return { stdout, failed: false };
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true };
  }
}

test('a required var that is missing from the pulled env fails the check', async () => {
  const dir = makeTree({ env: 'VITE_TASKS_API_BASE_URL=https://tasks-api.sindustries.co.nz/api/v1\n' });
  try {
    const result = await run(dir);
    assert.ok(result.failed, 'expected the check to fail');
    assert.match(result.stderr, /VITE_CLERK_PUBLISHABLE_KEY is not set/);
    assert.match(result.stderr, /VITE_CLERK_SIGN_IN_URL is not set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a required var that is empty in the pulled env fails the check', async () => {
  const dir = makeTree({
    env: [
      'VITE_CLERK_PUBLISHABLE_KEY=""',
      'VITE_CLERK_SIGN_IN_URL=""',
      '',
    ].join('\n'),
  });
  try {
    const result = await run(dir);
    assert.ok(result.failed, 'expected the check to fail');
    assert.match(result.stderr, /VITE_CLERK_PUBLISHABLE_KEY is empty/);
    assert.match(result.stderr, /VITE_CLERK_SIGN_IN_URL is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a required var that is present and non-empty passes', async () => {
  const dir = makeTree({
    env: [
      'VITE_CLERK_PUBLISHABLE_KEY=pk_live_example',
      'VITE_CLERK_SIGN_IN_URL=https://gymtrack.sindustries.co.nz/login',
      '',
    ].join('\n'),
  });
  try {
    const result = await run(dir);
    assert.equal(result.failed, false, `expected the check to pass, got: ${result.stderr ?? ''}`);
    assert.match(result.stdout, /"required":2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a var with a working example value is not required in a deploy', async () => {
  const dir = makeTree({ example: 'VITE_TASKS_API_BASE_URL=http://localhost:4001/api/v1\n' });
  try {
    const result = await run(dir);
    assert.equal(result.failed, false, `expected the check to pass, got: ${result.stderr ?? ''}`);
    assert.match(result.stdout, /"required":0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
