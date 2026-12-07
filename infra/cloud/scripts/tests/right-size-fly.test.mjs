#!/usr/bin/env node
/**
 * right-size-fly.test.mjs — contract tests for the guarded Fly
 * right-sizing operator CLI (task 2de2673e, "Right-size Fly infrastructure",
 * Slice 2).
 *
 * Slice 2 is the layer that may eventually delete a production Machine or
 * deallocate a static egress allocation. Every rule it enforces is a rule
 * about what it REFUSES, so the tests are mostly refusals:
 *
 *   1. ONE EXACT OBJECT. A bulk target is refused, not trimmed.
 *   2. EVIDENCE BEFORE ACTION. Stale, invalid or unreadable evidence
 *      blocks the change; an evidence document that does not mention the
 *      target blocks the change.
 *   3. UNREADABLE IS NEVER EMPTY. An unreadable health read, an empty
 *      event list and an unreadable topology each block the change and
 *      are recorded as unresolved.
 *   4. CONFIRMATION BINDS TO THE SNAPSHOT. The nonce is derived from the
 *      evidence AND the target, so it authorises exactly one object in
 *      exactly one snapshot.
 *
 * No secret value appears in this file: every fixture is obviously fake.
 *
 * Run:
 *   node --test infra/cloud/scripts/tests/right-size-fly.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_MAX_EVIDENCE_AGE_MS,
  buildInventory,
  buildVerificationRecord,
  computeConfirmationNonce,
  evaluatePreflight,
  main,
  parseArgs,
  planEgressDeallocation,
  planMachineDeletion,
} from '../right-size-fly.mjs';

const CAPTURED_AT = '2026-12-07T08:00:00Z';
const NOW = new Date('2026-12-07T08:10:00Z');

/**
 * A healthy rollback record. A change without one is refused.
 */
const ROLLBACK = { restore: 'fly machine start <machine-id>', verifiedAt: CAPTURED_AT };

/**
 * A healthy read: one route, healthy.
 */
const HEALTH = { routes: [{ path: '/__status', ok: true }] };

/**
 * An evidence document with three apps:
 *   - a DECLARED app whose runtime Machine is started (never removable);
 *   - an UNDECLARED app whose stopped Machine is stale (removable);
 *   - an app whose egress allocation is allowlisted (retained).
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function makeEvidence(overrides = {}) {
  return {
    schemaVersion: 1,
    capturedAt: CAPTURED_AT,
    organisation: 'sindustries-test',
    apps: [
      {
        name: 'sindustries-platform-production',
        declared: true,
        machines: [
          {
            id: 'machine-declared',
            app: 'sindustries-platform-production',
            state: 'started',
            release: 'rel-declared',
            processGroup: 'platform',
            memoryMb: 2048,
            classification: 'declared-runtime',
            evidence: ['the declared runtime of its app'],
          },
        ],
        egress: {
          fingerprints: [],
          owners: [],
          allowlistedFingerprints: [],
          decision: 'unresolved',
          reason: 'the provider returned no readable address for this allocation',
        },
      },
      {
        name: 'sindustries-retired-staging',
        declared: false,
        machines: [
          {
            id: 'machine-stale',
            app: 'sindustries-retired-staging',
            state: 'stopped',
            release: 'rel-stale',
            processGroup: 'app',
            memoryMb: 512,
            classification: 'stale',
            evidence: ['app is not declared by the repository and the machine is stopped'],
          },
        ],
        egress: {
          fingerprints: ['fingerprint-a'],
          owners: ['postgres-primary'],
          allowlistedFingerprints: [],
          decision: 'deallocate',
          reason: 'no address is allowlisted and every owner confirmed the allocation is unused',
        },
      },
      {
        name: 'sindustries-allowlisted-app',
        declared: false,
        machines: [],
        egress: {
          fingerprints: ['fingerprint-b'],
          owners: ['postgres-primary'],
          allowlistedFingerprints: ['fingerprint-b'],
          decision: 'retain',
          reason: '1 of 1 address(es) appear in a live allowlist',
        },
      },
    ],
    change: null,
    billing: null,
    ...overrides,
  };
}

/**
 * The blocker codes a result carries.
 *
 * @param {{ blockers: Array<{ code: string }> }} result
 * @returns {string[]}
 */
function codes(result) {
  return (result?.blockers ?? []).map((entry) => entry.code);
}

describe('right-size-fly: the confirmation nonce', () => {
  it('is stable for one target and one evidence snapshot', () => {
    const evidence = makeEvidence();
    const target = { kind: 'machine', id: 'machine-stale' };
    assert.equal(
      computeConfirmationNonce({ evidence, target }),
      computeConfirmationNonce({ evidence, target }),
    );
    assert.match(computeConfirmationNonce({ evidence, target }), /^[0-9a-f]{16}$/);
  });

  it('differs between targets', () => {
    const evidence = makeEvidence();
    const a = computeConfirmationNonce({ evidence, target: { kind: 'machine', id: 'machine-stale' } });
    const b = computeConfirmationNonce({
      evidence,
      target: { kind: 'machine', id: 'machine-declared' },
    });
    assert.notEqual(a, b);
  });

  it('differs between evidence snapshots, so a nonce cannot outlive its read', () => {
    const first = makeEvidence();
    const second = makeEvidence({ capturedAt: '2026-12-07T08:05:00Z' });
    const target = { kind: 'machine', id: 'machine-stale' };
    assert.notEqual(
      computeConfirmationNonce({ evidence: first, target }),
      computeConfirmationNonce({ evidence: second, target }),
    );
  });
});

describe('right-size-fly: the preflight gates', () => {
  it('passes for a stopped Machine of an undeclared app, and returns the nonce', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.blockers, []);
    assert.equal(result.nonce.length, 16);
  });

  it('refuses evidence that is older than the age limit', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence({ capturedAt: '2026-12-07T07:00:00Z' }),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('evidence-stale'));
  });

  it('refuses evidence it cannot validate', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence({ schemaVersion: 99 }),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('evidence-invalid'));
  });

  it('refuses a target the evidence does not contain', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-never-seen' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('target-unknown'));
  });

  it('refuses the declared runtime of a declared app', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-declared' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('target-declared-runtime'));
    assert.ok(codes(result).includes('target-active'));
  });

  it('refuses a concurrent release', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
      currentReleaseId: 'rel-newer',
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('concurrent-release'));
  });

  it('refuses config drift between the manifests and the evidence', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
      currentDeclaredMemoryMb: 256,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('config-drift'));
  });

  it('refuses a missing rollback', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: null,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('missing-rollback'));
  });

  it('treats an absent health read as unreadable, not as healthy', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: null,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('health-unreadable'));
  });

  it('refuses an unhealthy route', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: { routes: [{ path: '/__status', ok: false }] },
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('unhealthy-route'));
  });

  it('refuses an allowlisted egress allocation', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'egress', id: 'sindustries-allowlisted-app' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('egress-allowlisted'));
  });
});

describe('right-size-fly: planning a Machine removal', () => {
  const passing = () =>
    evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });

  it('plans one exact Machine when every gate passed', () => {
    const evidence = makeEvidence();
    const preflight = passing();
    const result = planMachineDeletion({
      evidence,
      machineId: 'machine-stale',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.equal(result.plan.action, 'delete-machine');
    assert.equal(result.plan.target.id, 'machine-stale');
    assert.equal(result.plan.target.app, 'sindustries-retired-staging');
    assert.equal(result.plan.preRead.capturedAt, CAPTURED_AT);
  });

  it('refuses more than one target instead of trimming it to one', () => {
    const evidence = makeEvidence();
    const preflight = passing();
    const result = planMachineDeletion({
      evidence,
      machineId: ['machine-stale', 'machine-declared'],
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('bulk-target-refused'));
  });

  it('refuses a target that names a pattern rather than one object', () => {
    const evidence = makeEvidence();
    const preflight = passing();
    const result = planMachineDeletion({
      evidence,
      machineId: 'machine-*',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('bulk-target-refused'));
  });

  it('refuses a nonce that does not match this target and snapshot', () => {
    const evidence = makeEvidence();
    const preflight = passing();
    const result = planMachineDeletion({
      evidence,
      machineId: 'machine-stale',
      preflight,
      nonce: '0000000000000000',
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('nonce-mismatch'));
  });

  it('refuses when the preflight did not pass', () => {
    const evidence = makeEvidence();
    const failed = evaluatePreflight({
      evidence,
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: null,
      health: HEALTH,
    });
    const result = planMachineDeletion({
      evidence,
      machineId: 'machine-stale',
      preflight: failed,
      nonce: '0000000000000000',
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('preflight-refused'));
  });
});

describe('right-size-fly: planning an egress deallocation', () => {
  it('plans one exact allocation whose owner confirmed it is unused', () => {
    const evidence = makeEvidence();
    const preflight = evaluatePreflight({
      evidence,
      target: { kind: 'egress', id: 'sindustries-retired-staging' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(preflight.ok, true, JSON.stringify(preflight.blockers));
    const result = planEgressDeallocation({
      evidence,
      appName: 'sindustries-retired-staging',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.equal(result.plan.action, 'deallocate-egress');
    assert.equal(result.plan.target.id, 'sindustries-retired-staging');
    assert.deepEqual(result.plan.egress.fingerprints, ['fingerprint-a']);
  });

  it('refuses an allowlisted allocation', () => {
    const evidence = makeEvidence();
    const preflight = evaluatePreflight({
      evidence,
      target: { kind: 'egress', id: 'sindustries-allowlisted-app' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(preflight.ok, false);
    const result = planEgressDeallocation({
      evidence,
      appName: 'sindustries-allowlisted-app',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('preflight-refused'));
  });
});

describe('right-size-fly: the inventory', () => {
  it('classifies the captured Machines against the declared topology', () => {
    const evidence = buildInventory({
      capture: {
        organisation: 'sindustries-test',
        capturedAt: CAPTURED_AT,
        apps: [
          {
            name: 'sindustries-platform-production',
            machines: [
              {
                id: 'machine-live',
                app: 'sindustries-platform-production',
                state: 'started',
                release_id: 'rel-live',
                config: {
                  process_groups: [{ type: 'app', name: 'platform', memory_mb: 2048 }],
                },
              },
            ],
          },
        ],
      },
      topology: {
        apps: {
          'sindustries-platform-production': {
            processGroups: [{ name: 'platform', memoryMb: 2048 }],
          },
        },
      },
    });
    assert.equal(evidence.schemaVersion, 1);
    assert.equal(evidence.apps.length, 1);
    assert.equal(evidence.apps[0].declared, true);
    assert.equal(evidence.apps[0].machines[0].classification, 'declared-runtime');
  });

  it('keeps an unreadable allocation unresolved rather than empty', () => {
    const evidence = buildInventory({
      capture: {
        organisation: 'sindustries-test',
        capturedAt: CAPTURED_AT,
        apps: [{ name: 'sindustries-platform-production', machines: [] }],
      },
      topology: { apps: {} },
    });
    assert.equal(evidence.apps[0].egress.decision, 'unresolved');
    assert.equal(evidence.apps[0].egress.fingerprints.length, 0);
  });
});

describe('right-size-fly: the verification record', () => {
  it('records an unreadable section as unresolved, never as empty', () => {
    const updated = buildVerificationRecord({
      evidence: makeEvidence(),
      postRead: {
        capturedAt: '2026-12-07T08:20:00Z',
        health: { routes: [{ path: '/__status', ok: true }] },
        topology: null,
        events: [],
        memory: null,
      },
    });
    assert.equal(updated.change.verifiedAt, '2026-12-07T08:20:00Z');
    assert.equal(updated.change.postRead.health.status, 'read');
    assert.equal(updated.change.postRead.topology.status, 'unresolved');
    assert.equal(updated.change.postRead.events.status, 'unresolved');
    assert.equal(updated.change.postRead.memory.status, 'unresolved');
    assert.ok(!('value' in updated.change.postRead.events));
  });
});

describe('right-size-fly: the CLI', () => {
  it('parses --flag value arguments', () => {
    const args = parseArgs(['--evidence', 'evidence.json', '--now']);
    assert.equal(args.evidence, 'evidence.json');
    assert.equal(args.now, true);
  });

  it('round-trips the nonce: preflight prints it, delete-machine consumes it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-fly-'));
    const evidencePath = join(dir, 'evidence.json');
    const rollbackPath = join(dir, 'rollback.json');
    const healthPath = join(dir, 'health.json');
    writeFileSync(evidencePath, JSON.stringify(makeEvidence()));
    writeFileSync(rollbackPath, JSON.stringify(ROLLBACK));
    writeFileSync(healthPath, JSON.stringify(HEALTH));

    const originalWrite = process.stdout.write.bind(process.stdout);
    const chunks = [];
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    let preflight;
    let plan;
    try {
      const preflightCode = main([
        'preflight',
        '--evidence',
        evidencePath,
        '--target',
        'machine-stale',
        '--now',
        '2026-12-07T08:10:00Z',
        '--rollback',
        rollbackPath,
        '--health',
        healthPath,
      ]);
      assert.equal(preflightCode, 0);
      preflight = JSON.parse(chunks.join(''));
      chunks.length = 0;

      const planCode = main([
        'delete-machine',
        '--evidence',
        evidencePath,
        '--machine',
        'machine-stale',
        '--now',
        '2026-12-07T08:10:00Z',
        '--rollback',
        rollbackPath,
        '--health',
        healthPath,
        '--confirm',
        preflight.nonce,
      ]);
      assert.equal(planCode, 0);
      plan = JSON.parse(chunks.join(''));
    } finally {
      process.stdout.write = originalWrite;
    }

    assert.equal(preflight.ok, true);
    assert.equal(plan.action, 'delete-machine');
    assert.equal(plan.target.id, 'machine-stale');
  });

  it('refuses a delete whose nonce does not match', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-fly-'));
    const evidencePath = join(dir, 'evidence.json');
    const rollbackPath = join(dir, 'rollback.json');
    const healthPath = join(dir, 'health.json');
    writeFileSync(evidencePath, JSON.stringify(makeEvidence()));
    writeFileSync(rollbackPath, JSON.stringify(ROLLBACK));
    writeFileSync(healthPath, JSON.stringify(HEALTH));

    const originalWrite = process.stdout.write.bind(process.stdout);
    const chunks = [];
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    let code;
    try {
      code = main([
        'delete-machine',
        '--evidence',
        evidencePath,
        '--machine',
        'machine-stale',
        '--now',
        '2026-12-07T08:10:00Z',
        '--rollback',
        rollbackPath,
        '--health',
        healthPath,
        '--confirm',
        '0000000000000000',
      ]);
    } finally {
      process.stdout.write = originalWrite;
    }

    assert.equal(code, 1);
    assert.ok(chunks.join('').includes('nonce-mismatch'));
  });
});

describe('right-size-fly: the age limit', () => {
  it('is thirty minutes by default', () => {
    assert.equal(DEFAULT_MAX_EVIDENCE_AGE_MS, 30 * 60 * 1000);
  });
});
