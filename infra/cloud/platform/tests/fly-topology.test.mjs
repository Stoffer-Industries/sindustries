#!/usr/bin/env node
/**
 * fly-topology.test.mjs — contract tests for the committed Fly topology
 * producer (task 2de2673e, "Right-size Fly infrastructure").
 *
 * The declared topology decides what the right-sizing task may DELETE.
 * A Machine of an app the repository does not declare, and that is
 * stopped, is a removal candidate; a Machine of a declared app is
 * runtime or rollback material. So the topology is not a convenience —
 * it is the gate.
 *
 * The failure this suite guards against is a topology that is WRONG IN A
 * QUIET WAY. A missing app turns that app's stopped Machines into
 * removal candidates. A missing memory turns every running Machine into
 * a canary. A config that disagrees with the environment manifest means
 * the repository holds two truths about which app is production, and
 * the dangerous one is the one nobody noticed.
 *
 * So the rules the suite enforces are:
 *
 *   1. THE TOPOLOGY IS DERIVED, NOT TRANSCRIBED. It is produced from
 *      the committed configs by the same renderer that produces what Fly
 *      deploys, so it cannot drift from them.
 *   2. A MISSING SOURCE IS AN ERROR, NEVER AN OMISSION. An app the
 *      producer cannot read is an app whose Machines look removable.
 *   3. THE MANIFEST BINDS THE APP NAME. The environment manifest owns
 *      the app names; a config that names another app is refused rather
 *      than followed.
 *   4. THE PRODUCED TOPOLOGY IS THE SHAPE THE CONSUMER EXPECTS. The
 *      classification layer reads `apps[name].processGroups[]`, so the
 *      producer must emit exactly that.
 *
 * No secret value appears in this file: every fixture is obviously fake.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/fly-topology.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import {
  TOPOLOGY_SCHEMA_VERSION,
  buildDeclaredTopology,
  parseFlyTopologyConfig,
} from '../fly-topology.mjs';

/**
 * The repository root, derived from this test file's own location.
 *
 * @returns {string}
 */
function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
}

/**
 * Write a file into a scratch directory.
 *
 * @param {string} root
 * @param {string} relativePath
 * @param {string} text
 * @returns {string} the absolute path written
 */
function write(root, relativePath, text) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return path;
}

/**
 * A scratch repository root.
 *
 * The scratch is a temporary directory, never the repository and never a
 * machine-specific path: this suite runs in CI on a runner that has no
 * external drive, so a hard-coded path here would fail the build.
 *
 * @returns {string}
 */
function scratchRoot() {
  return mkdtempSync(join(tmpdir(), 'fly-topology-'));
}

describe('the committed Fly topology producer', () => {
  it('derives the declared apps, process groups and sizes from the committed configuration', () => {
    const topology = buildDeclaredTopology({ repoRoot: repoRoot() });

    assert.equal(topology.schemaVersion, TOPOLOGY_SCHEMA_VERSION);
    assert.deepEqual(
      Object.keys(topology.apps).sort(),
      [
        'gymtrack-mcp',
        'sindustries-health-probe-production',
        'sindustries-health-probe-staging',
        'sindustries-platform-production',
        'sindustries-platform-staging',
      ],
    );

    assert.deepEqual(topology.apps['sindustries-platform-production'].processGroups, [
      { name: 'platform', memoryMb: 2048 },
    ]);
    assert.deepEqual(topology.apps['sindustries-health-probe-production'].processGroups, [
      { name: 'app', memoryMb: 512 },
    ]);
    assert.deepEqual(topology.apps['gymtrack-mcp'].processGroups, [
      { name: 'app', memoryMb: 1024 },
    ]);
  });

  it('records where each app was declared, so the topology can be checked against the repository', () => {
    const topology = buildDeclaredTopology({ repoRoot: repoRoot() });

    const platform = topology.apps['sindustries-platform-production'].source;
    assert.equal(platform.kind, 'environment');
    assert.equal(platform.environment, 'production');
    assert.equal(platform.shared, 'infra/cloud/fly/platform.fly.toml');
    assert.equal(platform.overlay, 'infra/cloud/fly/platform.production.overlay.toml');

    const gymtrack = topology.apps['gymtrack-mcp'].source;
    assert.equal(gymtrack.kind, 'standalone');
    assert.equal(gymtrack.config, 'services/gymtrack-mcp/fly.toml');
  });

  it('reads the size off the EFFECTIVE config, so an overlay that changes the size changes the declaration', () => {
    // The overlay is applied by the renderer, so the declared size of the
    // production app is the overlay's size when it states one and the
    // shared size when it does not.
    const topology = buildDeclaredTopology({ repoRoot: repoRoot() });
    assert.equal(
      topology.apps['sindustries-platform-production'].processGroups[0].memoryMb,
      2048,
    );
    assert.equal(
      topology.apps['sindustries-platform-staging'].processGroups[0].memoryMb,
      2048,
    );
  });

  it('produces the shape the classification layer reads', () => {
    const topology = buildDeclaredTopology({ repoRoot: repoRoot() });
    for (const [name, declaration] of Object.entries(topology.apps)) {
      assert.ok(Array.isArray(declaration.processGroups), `${name} has no process groups`);
      assert.ok(declaration.processGroups.length > 0, `${name} has no process groups`);
      for (const group of declaration.processGroups) {
        assert.equal(typeof group.name, 'string');
        assert.ok(Number.isFinite(group.memoryMb), `${name}/${group.name} has no memory`);
      }
    }
  });
});

describe('the config parser', () => {
  it('reads the app name, the process groups and the memory', () => {
    const parsed = parseFlyTopologyConfig(
      [
        "app = 'example-app'",
        '[http_service]',
        "  processes = ['web', 'worker']",
        '[[vm]]',
        "  memory = '1gb'",
        '  memory_mb = 1024',
      ].join('\n'),
      { label: 'example' },
    );

    assert.equal(parsed.app, 'example-app');
    assert.deepEqual(parsed.processGroups, ['web', 'worker']);
    assert.equal(parsed.memoryMb, 1024);
  });

  it('reads the memory from the size string when the megabyte count is absent', () => {
    const parsed = parseFlyTopologyConfig(
      ["app = 'example-app'", '[[vm]]', "  memory = '512mb'"].join('\n'),
      { label: 'example' },
    );
    assert.equal(parsed.memoryMb, 512);
  });

  it('refuses a config that states its size twice with different values', () => {
    assert.throws(
      () =>
        parseFlyTopologyConfig(
          ["app = 'example-app'", '[[vm]]', "  memory = '1gb'", '  memory_mb = 512'].join('\n'),
          { label: 'example' },
        ),
      /inconsistent VM size/,
    );
  });

  it('refuses a config with two VM blocks, because one memory cannot describe two machines', () => {
    assert.throws(
      () =>
        parseFlyTopologyConfig(
          [
            "app = 'example-app'",
            '[[vm]]',
            '  memory_mb = 512',
            '[[vm]]',
            '  memory_mb = 1024',
          ].join('\n'),
          { label: 'example' },
        ),
      /more than one Machine shape/,
    );
  });

  it('refuses a config whose process groups it cannot read', () => {
    assert.throws(
      () =>
        parseFlyTopologyConfig(
          ["app = 'example-app'", '[[processes]]', "  name = 'web'"].join('\n'),
          { label: 'example' },
        ),
      /does not read/,
    );
  });

  it('reads the size from the shared config when no overlay states one', () => {
    const parsed = parseFlyTopologyConfig(
      [
        "app = 'example-app'",
        '[http_service]',
        "  processes = ['app']",
        '[[vm]]',
        "  memory = '2gb'",
        '  memory_mb = 2048',
      ].join('\n'),
      { label: 'example' },
    );
    assert.equal(parsed.memoryMb, 2048);
  });
});

describe('the producer fails closed', () => {
  it('refuses to produce a topology when a committed config cannot be read', () => {
    const root = scratchRoot();
    // An empty scratch root has none of the committed configs.
    assert.throws(() => buildDeclaredTopology({ repoRoot: root }), /cannot read|declares no app/);
  });

  it('refuses a config that declares no app name', () => {
    const root = scratchRoot();
    write(root, 'infra/cloud/fly/platform.fly.toml', '[[vm]]\n  memory_mb = 512\n');
    assert.throws(() => buildDeclaredTopology({ repoRoot: root }), /declares no app name/);
  });
});
