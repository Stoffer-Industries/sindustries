import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyBuiltBundle, verifyLiveBundle } from '../scripts/verify-live-vercel-bundle.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vercel-bundle-'));
  mkdirSync(join(root, 'infra/cloud'), { recursive: true });
  writeFileSync(join(root, 'infra/cloud/hostname-matrix.json'), JSON.stringify({ surfaces: [
    { id: 'mission-control', kind: 'frontend', vercelProject: 'prod', production: 'app.example.com', staging: 'app.staging.example.com' },
    { id: 'tasks-api', kind: 'api', production: 'api.example.com', staging: 'api.staging.example.com' },
  ] }));
  writeFileSync(join(root, 'infra/cloud/vercel-env-matrix.json'), JSON.stringify({ vercelProjects: [{
    vercelProjectId: 'prod',
    environments: { production: { servesEnvironment: 'production', customDomain: 'app.example.com', env: {
      VITE_TASKS_API_BASE_URL: 'https://api.example.com/api/v1',
      VITE_TASKS_APP_URL: 'https://tasks.example.com',
    } } },
  }] }));
  return root;
}

function fetcher(bundle, assetStatus = 200) {
  return async (url) => String(url).endsWith('.js')
    ? new Response(bundle, { status: assetStatus })
    : new Response('<script type="module" src="/assets/index.js"></script>', { status: 200 });
}

function bundleDir(bundle, { html = '<script type="module" src="/assets/index.js"></script>', fileName = 'index.js' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-bundle-dir-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  writeFileSync(join(dir, 'assets', fileName), bundle);
  return dir;
}

test('clean production bundle passes', async () => {
  const root = fixture();
  try {
    const result = await verifyLiveBundle({ surface: 'mission-control', repoRoot: root, url: 'https://app.example.com/', fetchImpl: fetcher('https://api.example.com/api/v1 https://tasks.example.com') });
    assert.equal(result.expectedValues, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('staging leak and missing production value fail', async () => {
  const root = fixture();
  try {
    await assert.rejects(() => verifyLiveBundle({ surface: 'mission-control', repoRoot: root, url: 'https://app.example.com/', fetchImpl: fetcher('https://api.staging.example.com/api/v1') }), /missing expected production value|leaks staging value/);
    await assert.rejects(() => verifyLiveBundle({ surface: 'mission-control', repoRoot: root, url: 'https://app.example.com/', fetchImpl: fetcher('unrelated') }), /missing expected production value/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing asset fails', async () => {
  const root = fixture();
  try {
    await assert.rejects(() => verifyLiveBundle({ surface: 'mission-control', repoRoot: root, url: 'https://app.example.com/', fetchImpl: fetcher('', 404) }), /returned 404/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a deployment behind Vercel Authentication is reported as protected, not as a missing value', async () => {
  // Both production Vercel projects carry `ssoProtection:
  // all_except_custom_domains`, so an anonymous request to a candidate
  // URL is answered with Vercel's login page. Reading that page as if it
  // were the bundle is what failed the production frontend deploys from
  // 2026-12-06 onwards, with a misleading "missing expected production
  // value".
  const root = fixture();
  const loginPage = '<html><head><script type="module" src="/_next/static/immutable/chunks/login.js"></script></head></html>';
  try {
    await assert.rejects(
      () => verifyLiveBundle({
        surface: 'mission-control',
        repoRoot: root,
        url: 'https://candidate.vercel.app/',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          url: 'https://vercel.com/login?next=%2Fsso-api',
          headers: new Headers(),
          text: async () => loginPage
        })
      }),
      /behind Vercel Authentication/
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a live fetch that lands on another origin is refused as protected', async () => {
  const root = fixture();
  try {
    await assert.rejects(
      () => verifyLiveBundle({
        surface: 'mission-control',
        repoRoot: root,
        url: 'https://candidate.vercel.app/',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          url: 'https://vercel.com/login?next=%2Fsso-api',
          headers: new Headers(),
          text: async () => '<html><script src="/_next/chunk.js"></script></html>'
        })
      }),
      /behind Vercel Authentication/
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the built bundle is verified from disk', async () => {
  const root = fixture();
  const dir = bundleDir('const api="https://api.example.com/api/v1";const app="https://tasks.example.com";');
  try {
    const result = verifyBuiltBundle({ surface: 'mission-control', repoRoot: root, bundleDir: dir });
    assert.equal(result.mode, 'bundle-dir');
    assert.equal(result.expectedValues, 2);
    assert.equal(result.assets, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a built bundle missing a production value fails', async () => {
  const root = fixture();
  const dir = bundleDir('const api="https://api.example.com/api/v1";');
  try {
    assert.throws(
      () => verifyBuiltBundle({ surface: 'mission-control', repoRoot: root, bundleDir: dir }),
      /missing expected production value https:\/\/tasks.example.com/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a built bundle that leaks a staging value fails', async () => {
  const root = fixture();
  const dir = bundleDir('const api="https://api.example.com/api/v1";const app="https://tasks.example.com";const stale="https://app.staging.example.com";');
  try {
    assert.throws(
      () => verifyBuiltBundle({ surface: 'mission-control', repoRoot: root, bundleDir: dir }),
      /leaks staging value/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a built HTML that references an asset the build does not carry fails', async () => {
  const root = fixture();
  const dir = bundleDir('const api="https://api.example.com/api/v1";const app="https://tasks.example.com";', {
    html: '<script type="module" src="/assets/missing.js"></script>'
  });
  try {
    assert.throws(
      () => verifyBuiltBundle({ surface: 'mission-control', repoRoot: root, bundleDir: dir }),
      /references \/assets\/missing.js, which is not in the build output/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a value that only a lazily loaded chunk carries still counts as shipped', async () => {
  const root = fixture();
  const dir = bundleDir('const app="https://tasks.example.com";');
  try {
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'lazy.js'), 'const api="https://api.example.com/api/v1";');
    const result = verifyBuiltBundle({ surface: 'mission-control', repoRoot: root, bundleDir: dir });
    assert.equal(result.expectedValues, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
