import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const root = new URL('../../..', import.meta.url).pathname;
const script = join(root, 'tests/cloud/scripts/check-cross-app-sign-in-allow-list.mjs');
const allowListPath = 'apps/gymtrack/src/lib/externalSignInTarget.js';

test('the GymTrack cross-app sign-in allow-list matches the hostname matrix', async () => {
  const { stdout } = await exec('node', [script, root]);
  assert.match(stdout, /check passed/);
});

test('the check fails when the app stops allowing a frontend that shares the Clerk instance', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cross-app-allow-list-'));
  try {
    mkdirSync(join(fixture, 'apps/gymtrack/src/lib'), { recursive: true });
    mkdirSync(join(fixture, 'infra/cloud'), { recursive: true });
    writeFileSync(
      join(fixture, 'infra/cloud/hostname-matrix.json'),
      readFileSync(join(root, 'infra/cloud/hostname-matrix.json'), 'utf8')
    );
    const source = readFileSync(join(root, allowListPath), 'utf8')
      .replace("  'https://tasks.sindustries.co.nz',\n", '');
    writeFileSync(join(fixture, allowListPath), source);
    let failure;
    try { await exec('node', [script, fixture]); } catch (error) { failure = error; }
    assert.ok(failure);
    assert.match(`${failure.stdout}${failure.stderr}`, /does not allow https:\/\/tasks\.sindustries\.co\.nz/);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('the check fails when the app allows an origin that is not a shared frontend', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cross-app-allow-list-extra-'));
  try {
    mkdirSync(join(fixture, 'apps/gymtrack/src/lib'), { recursive: true });
    mkdirSync(join(fixture, 'infra/cloud'), { recursive: true });
    writeFileSync(
      join(fixture, 'infra/cloud/hostname-matrix.json'),
      readFileSync(join(root, 'infra/cloud/hostname-matrix.json'), 'utf8')
    );
    const source = readFileSync(join(root, allowListPath), 'utf8')
      .replace("  'https://tasks.staging.sindustries.co.nz',", "  'https://tasks.staging.sindustries.co.nz',\n  'https://attacker.example',");
    writeFileSync(join(fixture, allowListPath), source);
    let failure;
    try { await exec('node', [script, fixture]); } catch (error) { failure = error; }
    assert.ok(failure);
    assert.match(`${failure.stdout}${failure.stderr}`, /allows https:\/\/attacker\.example/);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
