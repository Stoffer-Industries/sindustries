import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertDeploymentReady } from '../scripts/assert-vercel-deployment-ready.mjs';

function bundleDir(files = { 'index.html': '<script src="/assets/index-abc.js"></script>', 'assets/index-abc.js': 'const api="x";' }) {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-ready-'));
  for (const [name, body] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

const ready = {
  id: 'dpl_1',
  url: 'candidate.vercel.app',
  target: 'production',
  readyState: 'READY'
};

const fileTree = (assetName) => [
  {
    name: 'src',
    type: 'directory',
    children: [
      {
        name: '.vercel',
        type: 'directory',
        children: [
          {
            name: 'output',
            type: 'directory',
            children: [
              {
                name: 'static',
                type: 'directory',
                children: [
                  { name: 'index.html', type: 'file' },
                  { name: 'assets', type: 'directory', children: [{ name: assetName, type: 'file' }] }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
];

test('a ready candidate passes', async () => {
  const result = await assertDeploymentReady({
    url: 'https://candidate.vercel.app',
    token: 'token',
    inspectImpl: async () => ready
  });
  assert.equal(result.deploymentId, 'dpl_1');
  assert.equal(result.readyState, 'READY');
});

test('a candidate that is not ready fails', async () => {
  await assert.rejects(
    () => assertDeploymentReady({
      url: 'https://candidate.vercel.app',
      token: 'token',
      inspectImpl: async () => ({ ...ready, readyState: 'BUILDING' })
    }),
    /is BUILDING, not READY/
  );
});

test('a candidate that does not exist fails', async () => {
  await assert.rejects(
    () => assertDeploymentReady({
      url: 'https://candidate.vercel.app',
      token: 'token',
      inspectImpl: async () => ({})
    }),
    /does not exist/
  );
});

test('a candidate that does not target production fails', async () => {
  await assert.rejects(
    () => assertDeploymentReady({
      url: 'https://candidate.vercel.app',
      token: 'token',
      inspectImpl: async () => ({ ...ready, target: 'preview' })
    }),
    /targets preview, not production/
  );
});

test('a candidate that does not carry the verified build files fails', async () => {
  const dir = bundleDir();
  try {
    await assert.rejects(
      () => assertDeploymentReady({
        url: 'https://candidate.vercel.app',
        token: 'token',
        bundleDir: dir,
        inspectImpl: async () => ready,
        fetchImpl: async () => new Response(JSON.stringify(fileTree('index-OLD.js')), { status: 200 })
      }),
      /does not carry \d+ verified build file/
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a candidate that carries the verified build files passes', async () => {
  const dir = bundleDir();
  try {
    const result = await assertDeploymentReady({
      url: 'https://candidate.vercel.app',
      token: 'token',
      bundleDir: dir,
      inspectImpl: async () => ready,
      fetchImpl: async () => new Response(JSON.stringify(fileTree('index-abc.js')), { status: 200 })
    });
    assert.equal(result.verifiedFiles, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
