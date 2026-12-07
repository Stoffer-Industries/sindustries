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
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_MAX_EVIDENCE_AGE_MS,
  READ_ONLY_FLY_COMMANDS,
  assertReadOnlyFlyCommand,
  buildCandidateConfig,
  buildFlyInventoryCapture,
  buildInventory,
  buildReconciliation,
  buildVerificationRecord,
  candidateSurfaces,
  diffVmMemoryOnly,
  captureFlyOrganisation,
  computeConfirmationNonce,
  evaluateHealthRead,
  evaluatePostChangeRead,
  evaluatePreflight,
  headroomFacts,
  findGitRoot,
  isReadOnlyFlyCommand,
  main,
  parseArgs,
  planEgressDeallocation,
  planMachineDeletion,
  projectCaptureForPricing,
  projectFlyAllocation,
  projectFlyMachine,
  resolveTopologyInput,
  runFlyJson,
  writeCandidateConfig,
} from '../right-size-fly.mjs';
import { estimateMonthlyCost } from '../../platform/fly-cost-model.mjs';

const CAPTURED_AT = '2026-12-07T08:00:00Z';
const NOW = new Date('2026-12-07T08:10:00Z');

/**
 * A healthy rollback record for the deletion of `machine-stale`.
 *
 * A change without one is refused, and so is one that cannot restore THIS
 * target: Fly cannot restore a deleted Machine, so the rollback has to be
 * a recreate path that names the app, the region and the size of the
 * Machine it replaces.
 */
const ROLLBACK = {
  restore: 'fly machine run --app sindustries-retired-staging --region syd --memory-mb 512',
  app: 'sindustries-retired-staging',
  machineId: 'machine-stale',
  region: 'syd',
  memoryMb: 512,
  verifiedAt: CAPTURED_AT,
};

/**
 * A healthy rollback record for the deletion of `machine-staging`.
 */
const STAGING_ROLLBACK = {
  restore: 'fly machine run --app sindustries-platform-staging --region syd --memory-mb 2048',
  app: 'sindustries-platform-staging',
  machineId: 'machine-staging',
  region: 'syd',
  memoryMb: 2048,
  verifiedAt: CAPTURED_AT,
};

/**
 * A healthy rollback record for the deallocation of an egress allocation.
 *
 * A reallocated address is a DIFFERENT address, so the rollback carries
 * the allowlist change that the new address forces.
 */
const EGRESS_ROLLBACK = {
  restore: 'fly ips allocate --app sindustries-retired-staging --region syd',
  app: 'sindustries-retired-staging',
  fingerprints: ['fingerprint-a'],
  allowlistChange: 'the postgres-primary allowlist is updated with the reallocated address',
  verifiedAt: CAPTURED_AT,
};

/**
 * A healthy read: one route, healthy.
 */
const HEALTH = { routes: [{ path: '/__status', ok: true }] };

/**
 * The app scope of the production environment, as the environment manifest
 * resolves it: production owns the platform app and the health-probe app,
 * and staging owns its own two.
 */
const PRODUCTION_SCOPE = {
  environment: 'production',
  apps: ['sindustries-platform-production', 'sindustries-health-probe-production'],
  otherEnvironment: 'staging',
  otherApps: ['sindustries-platform-staging', 'sindustries-health-probe-staging'],
};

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
 * The organisation and the apps the pre-change read covered.
 *
 * The post-change read is judged against these facts: it has to be a read
 * of the SAME organisation, covering the SAME apps. Without them the two
 * reads cannot be matched to each other at all.
 */
const EVIDENCE_ORGANISATION = 'sindustries-test';
const EVIDENCE_APP_NAMES = [
  'sindustries-platform-production',
  'sindustries-retired-staging',
  'sindustries-allowlisted-app',
];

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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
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
    const result = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'egress', id: 'sindustries-allowlisted-app' },
      now: NOW,
      rollback: EGRESS_ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('egress-allowlisted'));
  });
});

describe('right-size-fly: the rollback gate', () => {
  const preflightWith = (rollback, target = { kind: 'machine', id: 'machine-stale' }) =>
    evaluatePreflight({
      environment: 'production',
      scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target,
      now: NOW,
      rollback,
      health: HEALTH,
    });

  it('accepts a rollback that recreates the Machine it replaces', () => {
    const result = preflightWith(ROLLBACK);
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.blockers, []);
  });

  it('refuses a rollback that names no restore step', () => {
    const result = preflightWith({ ...ROLLBACK, restore: '   ' });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-incomplete'));
  });

  it('refuses a rollback that cannot recreate the Machine it replaces', () => {
    const result = preflightWith({ restore: 'n/a' });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-incomplete'));
    const messages = result.blockers.map((entry) => entry.message).join(' | ');
    assert.match(messages, /names no app/);
    assert.match(messages, /names no region/);
    assert.match(messages, /names no size/);
  });

  it('refuses a rollback that restores a different Machine', () => {
    const result = preflightWith({ ...ROLLBACK, machineId: 'machine-declared' });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-mismatch'));
  });

  it('refuses a rollback that recreates a different size', () => {
    const result = preflightWith({ ...ROLLBACK, memoryMb: 1024 });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-mismatch'));
  });

  it('refuses a rollback that restores a Machine of another app', () => {
    const result = preflightWith({ ...ROLLBACK, app: 'sindustries-platform-production' });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-mismatch'));
  });

  it('accepts an egress rollback that reallocates the address and records the allowlist change', () => {
    const result = preflightWith(EGRESS_ROLLBACK, {
      kind: 'egress',
      id: 'sindustries-retired-staging',
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
  });

  it('refuses an egress rollback that records no allowlist change', () => {
    const result = preflightWith(
      { ...EGRESS_ROLLBACK, allowlistChange: '' },
      { kind: 'egress', id: 'sindustries-retired-staging' },
    );
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-incomplete'));
    const messages = result.blockers.map((entry) => entry.message).join(' | ');
    assert.match(messages, /allowlist change/);
  });

  it('refuses an egress rollback that names another app', () => {
    const result = preflightWith(
      { ...EGRESS_ROLLBACK, app: 'sindustries-allowlisted-app' },
      { kind: 'egress', id: 'sindustries-retired-staging' },
    );
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-mismatch'));
  });

  it('refuses an egress rollback that names an allocation the app does not have', () => {
    const result = preflightWith(
      { ...EGRESS_ROLLBACK, fingerprints: ['fingerprint-z'] },
      { kind: 'egress', id: 'sindustries-retired-staging' },
    );
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('rollback-mismatch'));
  });
});

describe('right-size-fly: planning a Machine removal', () => {
  const passing = () =>
    evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });

  it('plans one exact Machine when every gate passed', () => {
    const evidence = makeEvidence();
    const preflight = passing();
    const result = planMachineDeletion({ environment: 'production',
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
    const result = planMachineDeletion({ environment: 'production',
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
    const result = planMachineDeletion({ environment: 'production',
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
    const result = planMachineDeletion({ environment: 'production',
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
    const failed = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
      evidence,
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: null,
      health: HEALTH,
    });
    const result = planMachineDeletion({ environment: 'production',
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
    const preflight = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
      evidence,
      target: { kind: 'egress', id: 'sindustries-retired-staging' },
      now: NOW,
      rollback: EGRESS_ROLLBACK,
      health: HEALTH,
    });
    assert.equal(preflight.ok, true, JSON.stringify(preflight.blockers));
    const result = planEgressDeallocation({ environment: 'production',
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
    const preflight = evaluatePreflight({ environment: 'production', scope: PRODUCTION_SCOPE,
      evidence,
      target: { kind: 'egress', id: 'sindustries-allowlisted-app' },
      now: NOW,
      rollback: EGRESS_ROLLBACK,
      health: HEALTH,
    });
    assert.equal(preflight.ok, false);
    const result = planEgressDeallocation({ environment: 'production',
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

  it('audits only the static egress allocation and records what it left out', () => {
    const evidence = buildInventory({
      capture: {
        organisation: 'sindustries-test',
        capturedAt: CAPTURED_AT,
        apps: [
          {
            name: 'sindustries-platform-production',
            machines: [],
            egress: {
              addresses: ['203.0.113.7', '203.0.113.8'],
              allocations: [
                { id: 'a1', address: '203.0.113.7', type: 'shared_v4' },
                { id: 'a2', address: '203.0.113.8', type: 'egress_v4' },
              ],
            },
          },
        ],
      },
      topology: { apps: {} },
    });

    const egress = evidence.apps[0].egress;
    assert.equal(egress.fingerprints.length, 1);
    assert.equal(egress.planIncludedCount, 1);
    assert.deepEqual(egress.types, { shared_v4: 1, egress_v4: 1 });
    assert.ok(egress.reason.includes('1 of 1 address(es)'));
  });

  it('records an app that holds only plan-included addresses as having nothing to deallocate', () => {
    const evidence = buildInventory({
      capture: {
        organisation: 'sindustries-test',
        capturedAt: CAPTURED_AT,
        apps: [
          {
            name: 'sindustries-platform-staging',
            machines: [],
            egress: {
              addresses: ['203.0.113.7', '203.0.113.8'],
              allocations: [
                { id: 'a1', address: '203.0.113.7', type: 'shared_v4' },
                { id: 'a2', address: '203.0.113.8', type: 'v6' },
              ],
            },
          },
        ],
      },
      topology: { apps: {} },
    });

    const egress = evidence.apps[0].egress;
    assert.equal(egress.decision, 'retain');
    assert.equal(egress.fingerprints.length, 0);
    assert.equal(egress.planIncludedCount, 2);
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

/**
 * Slice 20: the post-change read is JUDGED, not only filed.
 *
 * The preflight refuses a change when production is unhealthy BEFORE it
 * happens. The post-change read was only RECORDED: a health check that came
 * back DOWN after a resize was written into the evidence as a section that
 * was "read", and `verify` exited 0. AC6 asks for a POST-CHANGE HEALTH
 * VERIFICATION, and a recorder is not a verification — a failed trial left
 * behind a record that looked exactly like a successful one.
 *
 * These tests are the refusals: a post-read that cannot prove the trial
 * passed must not read as a pass.
 */
describe('right-size-fly: the post-change read is judged', () => {
  const goodPostRead = () => ({
    capturedAt: '2026-12-07T08:20:00Z',
    organisation: EVIDENCE_ORGANISATION,
    health: { routes: [{ path: '/__status', ok: true }] },
    topology: {
      apps: [
        { name: 'sindustries-platform-production', machineCount: 1 },
        { name: 'sindustries-retired-staging', machineCount: 1 },
        { name: 'sindustries-allowlisted-app', machineCount: 0 },
      ],
    },
    events: { ooms: 0, restarts: 0 },
    memory: { limitMb: 256, peakWorkingSetMb: 180 },
  });

  const codes = (result) => result.blockers.map((entry) => entry.code);

  it('passes a complete, healthy, stable post-read', () => {
    const result = evaluatePostChangeRead({ postRead: goodPostRead(), preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.deepEqual(result.blockers, []);
    assert.equal(result.ok, true);
  });

  it('fails a post-read with no read at all', () => {
    const result = evaluatePostChangeRead({ postRead: null, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-missing'));
  });

  it('fails a post-read with no capture time', () => {
    const postRead = goodPostRead();
    delete postRead.capturedAt;
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-missing'));
  });

  it('fails a post-read whose health route is not ok', () => {
    const postRead = goodPostRead();
    postRead.health = { routes: [{ path: '/__status', ok: false }] };
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('unhealthy-route'));
  });

  it('fails a post-read with no health read at all', () => {
    const postRead = goodPostRead();
    postRead.health = null;
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('health-unreadable'));
  });

  it('fails a post-read that records an OOM or a restart', () => {
    const withOom = goodPostRead();
    withOom.events = { ooms: 1, restarts: 0 };
    assert.ok(codes(evaluatePostChangeRead({ postRead: withOom, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES })).includes('production-unstable'));

    const withRestart = goodPostRead();
    withRestart.events = { ooms: 0, restarts: 2 };
    assert.ok(codes(evaluatePostChangeRead({ postRead: withRestart, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES })).includes('production-unstable'));
  });

  it('fails a post-read whose events section carries no counters', () => {
    const postRead = goodPostRead();
    postRead.events = { nothing: 'useful' };
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-incomplete'));
  });

  it('fails a post-read whose section could not be read', () => {
    const postRead = goodPostRead();
    postRead.topology = null;
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-incomplete'));
  });

  it('judges the health read with the SAME rules the preflight uses', () => {
    const health = { routes: [{ path: '/__status', ok: false }] };
    const preflight = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: '2026-12-07T08:10:00Z',
      rollback: ROLLBACK,
      health,
    });
    const post = evaluatePostChangeRead({ postRead: { ...goodPostRead(), health }, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.ok(codes(preflight).includes('unhealthy-route'));
    assert.ok(codes(post).includes('unhealthy-route'));
  });

  it('records the verdict in the evidence, and a failed verdict stays failed', () => {
    const failed = buildVerificationRecord({
      evidence: makeEvidence(),
      postRead: { ...goodPostRead(), health: { routes: [{ path: '/__status', ok: false }] } },
    });
    assert.equal(failed.change.verification.status, 'failed');
    assert.ok(failed.change.verification.blockers.length > 0);

    const passed = buildVerificationRecord({ evidence: makeEvidence(), postRead: goodPostRead() });
    assert.equal(passed.change.verification.status, 'verified');
    assert.deepEqual(passed.change.verification.blockers, []);
  });

  it('carries the observed headroom and names the threshold judgement ungraded', () => {
    const updated = buildVerificationRecord({ evidence: makeEvidence(), postRead: goodPostRead() });
    assert.deepEqual(updated.change.verification.headroom, {
      limitMb: 256,
      peakWorkingSetMb: 180,
      peakRatio: 0.703,
    });
    assert.ok(updated.change.verification.unjudged.includes('headroom-threshold'));
  });
});

/**
 * The post-change read must come AFTER the pre-change read.
 *
 * The evidence document IS the pre-change read. Handing `verify` that same
 * document as the post-read — or a read from before the trial — proves
 * nothing about the change, and the record would carry a "verified" verdict
 * stamped with a time before the trial began: the failure slice 20 closed,
 * reopened through a different door.
 */
describe('right-size-fly: the post-change read must come after the pre-change read', () => {
  const goodPostRead = () => ({
    capturedAt: '2026-12-07T08:20:00Z',
    organisation: EVIDENCE_ORGANISATION,
    health: { routes: [{ path: '/__status', ok: true }] },
    topology: {
      apps: EVIDENCE_APP_NAMES.map((name) => ({ name, machineCount: 1 })),
    },
    events: { ooms: 0, restarts: 0 },
    memory: { limitMb: 256, peakWorkingSetMb: 180 },
  });

  const codes = (result) => result.blockers.map((entry) => entry.code);

  it('fails a post-read captured BEFORE the pre-change read', () => {
    const postRead = { ...goodPostRead(), capturedAt: '2026-12-07T07:30:00Z' };
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-not-after-change'));
  });

  it('fails a post-read captured at the SAME instant as the pre-change read', () => {
    const postRead = { ...goodPostRead(), capturedAt: CAPTURED_AT };
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-not-after-change'));
  });

  it('fails when the pre-change read carries no readable capture time', () => {
    const result = evaluatePostChangeRead({
      postRead: goodPostRead(),
      preReadCapturedAt: null, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-order-unprovable'));
  });

  it('fails when the post-change read carries an unreadable capture time', () => {
    const postRead = { ...goodPostRead(), capturedAt: 'not-a-timestamp' };
    const result = evaluatePostChangeRead({ postRead, preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-order-unprovable'));
  });

  it('accepts a post-read captured after the pre-change read', () => {
    const result = evaluatePostChangeRead({
      postRead: goodPostRead(),
      preReadCapturedAt: CAPTURED_AT, preReadOrganisation: EVIDENCE_ORGANISATION, preReadAppNames: EVIDENCE_APP_NAMES,
    });
    assert.deepEqual(result.blockers, []);
    assert.equal(result.ok, true);
  });

  it('records the failed verdict, with BOTH capture times, so the order is visible', () => {
    const updated = buildVerificationRecord({
      evidence: makeEvidence(),
      postRead: { ...goodPostRead(), capturedAt: '2026-12-07T07:30:00Z' },
    });
    assert.equal(updated.change.verification.status, 'failed');
    assert.ok(
      updated.change.verification.blockers.some(
        (entry) => entry.code === 'post-read-not-after-change',
      ),
    );
    assert.equal(updated.change.verification.preReadCapturedAt, CAPTURED_AT);
    assert.equal(updated.change.verification.postReadCapturedAt, '2026-12-07T07:30:00Z');
  });
});

/**
 * Slice 23: the post-change read must be OF the organisation that was
 * changed, and must cover it.
 *
 * The post-read was judged on its own contents — health, counters,
 * completeness, and (slice 22) its order against the pre-read. Nothing
 * bound it to the organisation: the read did not have to name one, and
 * nothing checked that the organisation it named was the one the change
 * was made in. Nor did the read have to cover the organisation: a
 * topology naming ONE of the organisation's apps verified a change to
 * all of them.
 *
 * So a read of another organisation — or of a part of this one — passed
 * every other check and read as a successful trial. Reproduced live
 * before the fix: `status: "verified"`, no blockers, for a post-read
 * naming `some-other-customer-org` and one of two apps.
 */
describe('right-size-fly: the post-change read must be of the organisation that was changed', () => {
  const goodPostRead = () => ({
    capturedAt: '2026-12-07T08:20:00Z',
    organisation: EVIDENCE_ORGANISATION,
    health: { routes: [{ path: '/__status', ok: true }] },
    topology: {
      apps: EVIDENCE_APP_NAMES.map((name) => ({ name, machineCount: 1 })),
    },
    events: { ooms: 0, restarts: 0 },
    memory: { limitMb: 256, peakWorkingSetMb: 180 },
  });

  const codes = (result) => result.blockers.map((entry) => entry.code);

  const judge = (postRead, overrides = {}) =>
    evaluatePostChangeRead({
      postRead,
      preReadCapturedAt: CAPTURED_AT,
      preReadOrganisation: EVIDENCE_ORGANISATION,
      preReadAppNames: EVIDENCE_APP_NAMES,
      ...overrides,
    });

  it('fails a post-read of ANOTHER organisation', () => {
    const postRead = { ...goodPostRead(), organisation: 'some-other-customer-org' };
    const result = judge(postRead);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-organisation-mismatch'));
  });

  it('fails a post-read that names no organisation at all', () => {
    const postRead = goodPostRead();
    delete postRead.organisation;
    const result = judge(postRead);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-organisation-unknown'));
  });

  it('fails when the pre-change read names no organisation, because the match is unprovable', () => {
    const result = judge(goodPostRead(), { preReadOrganisation: null });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-organisation-unprovable'));
  });

  it('fails a post-read that skips an app the pre-change read covered', () => {
    const postRead = goodPostRead();
    postRead.topology = {
      apps: [{ name: 'sindustries-platform-production', machineCount: 1 }],
    };
    const result = judge(postRead);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-app-absent'));
  });

  it('fails a post-read whose topology names no app list', () => {
    const postRead = goodPostRead();
    postRead.topology = { machines: [] };
    const result = judge(postRead);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('post-read-incomplete'));
  });

  it('accepts a post-read of the same organisation covering the same apps', () => {
    const result = judge(goodPostRead());
    assert.deepEqual(result.blockers, []);
    assert.equal(result.ok, true);
  });

  it('records the organisation it verified, so the identity is visible in the record', () => {
    const updated = buildVerificationRecord({
      evidence: makeEvidence(),
      postRead: { ...goodPostRead(), organisation: 'some-other-customer-org' },
    });
    assert.equal(updated.change.verification.status, 'failed');
    assert.equal(updated.change.verification.organisation, EVIDENCE_ORGANISATION);
    assert.equal(updated.change.verification.postReadOrganisation, 'some-other-customer-org');
    assert.ok(updated.change.verification.judged.includes('identity'));
    assert.ok(updated.change.verification.judged.includes('coverage'));
  });
});

describe('right-size-fly: the CLI judges the verification', () => {
  const runVerify = (postRead) => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-fly-verify-'));
    const evidencePath = join(dir, 'evidence.json');
    const postReadPath = join(dir, 'post-read.json');
    const outPath = join(dir, 'out.json');
    writeFileSync(evidencePath, JSON.stringify(makeEvidence()));
    writeFileSync(postReadPath, JSON.stringify(postRead));

    const originalWrite = process.stdout.write.bind(process.stdout);
    const originalError = console.error;
    const chunks = [];
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    console.error = () => {};
    let code;
    try {
      code = main(['verify', '--evidence', evidencePath, '--post-read', postReadPath, '--out', outPath]);
    } finally {
      process.stdout.write = originalWrite;
      console.error = originalError;
    }
    return { code, record: JSON.parse(readFileSync(outPath, 'utf8')) };
  };

  const goodPostRead = () => ({
    capturedAt: '2026-12-07T08:20:00Z',
    organisation: EVIDENCE_ORGANISATION,
    health: { routes: [{ path: '/__status', ok: true }] },
    topology: {
      apps: EVIDENCE_APP_NAMES.map((name) => ({ name, machineCount: 1 })),
    },
    events: { ooms: 0, restarts: 0 },
    memory: { limitMb: 256, peakWorkingSetMb: 180 },
  });

  it('exits 0 when the post-change read verifies', () => {
    const { code, record } = runVerify(goodPostRead());
    assert.equal(code, 0);
    assert.equal(record.change.verification.status, 'verified');
  });

  it('exits non-zero when the post-change read fails, and still records it', () => {
    const postRead = goodPostRead();
    postRead.health = { routes: [{ path: '/__status', ok: false }] };
    const { code, record } = runVerify(postRead);
    assert.notEqual(code, 0);
    assert.equal(record.change.verification.status, 'failed');
    assert.ok(record.change.verification.blockers.length > 0);
  });

  it('exits non-zero when the post-change read was taken BEFORE the pre-change read', () => {
    const { code, record } = runVerify({ ...goodPostRead(), capturedAt: '2026-12-07T07:30:00Z' });
    assert.notEqual(code, 0);
    assert.equal(record.change.verification.status, 'failed');
    assert.ok(
      record.change.verification.blockers.some(
        (entry) => entry.code === 'post-read-not-after-change',
      ),
    );
  });

  it('exits non-zero when the post-change read is of ANOTHER organisation', () => {
    const { code, record } = runVerify({
      ...goodPostRead(),
      organisation: 'some-other-customer-org',
    });
    assert.notEqual(code, 0);
    assert.equal(record.change.verification.status, 'failed');
    assert.ok(
      record.change.verification.blockers.some(
        (entry) => entry.code === 'post-read-organisation-mismatch',
      ),
    );
  });

  it('exits non-zero when the post-change read skips an app the pre-change read covered', () => {
    const postRead = goodPostRead();
    postRead.topology = { apps: [{ name: 'sindustries-platform-production', machineCount: 1 }] };
    const { code, record } = runVerify(postRead);
    assert.notEqual(code, 0);
    assert.equal(record.change.verification.status, 'failed');
    assert.ok(
      record.change.verification.blockers.some(
        (entry) => entry.code === 'post-read-app-absent',
      ),
    );
  });

  it('refuses to verify the PRE-change read against itself', () => {
    const { code, record } = runVerify({ ...goodPostRead(), capturedAt: CAPTURED_AT });
    assert.notEqual(code, 0);
    assert.equal(record.change.verification.status, 'failed');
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
        '--environment',
        'production',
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
        '--environment',
        'production',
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
        '--environment',
        'production',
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

describe('right-size-fly: the capture producer', () => {
  /**
   * A provider Machine as `fly machines list --json` emits it. Every value
   * is fake.
   *
   * @param {object} overrides
   * @returns {object}
   */
  function providerMachine(overrides = {}) {
    return {
      id: '8d99670f11de08',
      name: 'young-lake-3097',
      state: 'started',
      region: 'syd',
      image_ref: {
        registry: 'registry.fly.io',
        repository: 'sindustries-platform-production',
        tag: 'deployment-01M96ZC2EQ6TRNK5G2YT013YCG',
        digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        labels: { GH_REPO: 'Stoffer-Industries/sindustries' },
      },
      private_ip: 'fd00:dead:beef::1',
      created_at: '2026-11-16T10:03:58Z',
      updated_at: '2026-12-07T00:46:16Z',
      config: {
        env: { FLY_PROCESS_GROUP: 'platform', NODE_ENV: 'production' },
        guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 },
        metadata: {
          fly_process_group: 'platform',
          fly_release_id: 'rel_8ld7y4lmok992nwo',
          fly_release_version: '25',
        },
        services: [{ protocol: 'tcp', internal_port: 8080 }],
      },
      ...overrides,
    };
  }

  /**
   * The allocations as `fly ips list --json` emits them: PascalCase keys.
   *
   * @param {object} overrides
   * @returns {object}
   */
  function providerAllocation(overrides = {}) {
    return {
      ID: '',
      Address: '203.0.113.10',
      Type: 'egress_v4',
      Region: 'syd',
      CreatedAt: '2026-11-17T13:18:23.961Z',
      ServiceName: '',
      Network: null,
      ...overrides,
    };
  }

  it('keeps the provider-native field paths the parser reads', () => {
    const projected = projectFlyMachine(providerMachine(), 'sindustries-platform-production');

    assert.equal(projected.id, '8d99670f11de08');
    assert.equal(projected.app, 'sindustries-platform-production');
    assert.equal(projected.state, 'started');
    assert.equal(projected.config.guest.memory_mb, 2048);
    assert.equal(projected.config.metadata.fly_release_id, 'rel_8ld7y4lmok992nwo');
    assert.equal(projected.config.metadata.fly_process_group, 'platform');
  });

  it('drops the private address, the image digest and the environment', () => {
    const serialised = JSON.stringify(projectFlyMachine(providerMachine(), 'an-app'));

    assert.equal(serialised.includes('fd00:dead:beef'), false);
    assert.equal(serialised.includes('sha256:0000'), false);
    assert.equal(serialised.includes('NODE_ENV'), false);
    assert.equal(serialised.includes('GH_REPO'), false);
  });

  it('keeps the size of a Machine the provider reported in the older process-group shape', () => {
    const raw = providerMachine({
      config: {
        metadata: { fly_process_group: 'platform' },
        process_groups: [
          { name: 'console', type: 'console', memory_mb: 256 },
          { name: 'platform', type: 'app', memory_mb: 2048, cpus: 1, cpu_kind: 'shared' },
        ],
      },
    });

    const projected = projectFlyMachine(raw, 'sindustries-platform-production');

    assert.equal(projected.config.guest.memory_mb, 2048);
    assert.equal(projected.config.guest.cpus, 1);
    assert.equal(projected.config.guest.cpu_kind, 'shared');
  });

  it('keeps the size of a Machine whose guest block names no CPU kind', () => {
    const raw = providerMachine({ config: { guest: { cpus: 1, memory_mb: 512 } } });

    const projected = projectFlyMachine(raw, 'an-app');

    assert.equal(projected.config.guest.memory_mb, 512);
    assert.equal(projected.config.guest.cpus, 1);
  });

  it('reads the PascalCase allocation shape the provider emits', () => {
    const allocation = projectFlyAllocation(providerAllocation());

    assert.equal(allocation.address, '203.0.113.10');
    assert.equal(allocation.type, 'egress_v4');
    assert.equal(allocation.region, 'syd');
  });

  it('refuses a capture that read no app at all', () => {
    assert.throws(
      () => buildFlyInventoryCapture({ organisation: 'personal', capturedAt: '2026-12-07T09:00:00Z', apps: [] }),
      /read no apps/,
    );
  });

  it('refuses a machine that cannot be attributed to an app', () => {
    assert.throws(
      () =>
        buildFlyInventoryCapture({
          organisation: 'personal',
          capturedAt: '2026-12-07T09:00:00Z',
          apps: [{ name: '', machines: [providerMachine()], allocations: [] }],
        }),
      /app with no name/,
    );
  });

  it('refuses a machine with no provider id rather than dropping it', () => {
    assert.throws(
      () =>
        buildFlyInventoryCapture({
          organisation: 'personal',
          capturedAt: '2026-12-07T09:00:00Z',
          apps: [{ name: 'an-app', machines: [{ state: 'started' }], allocations: [] }],
        }),
      /no provider id/,
    );
  });

  it('refuses an egress allocation payload that is not a list rather than pricing egress at zero', () => {
    assert.throws(
      () =>
        buildFlyInventoryCapture({
          organisation: 'personal',
          capturedAt: '2026-12-07T09:00:00Z',
          apps: [{ name: 'an-app', machines: [providerMachine()], allocations: { TotalCount: 0 } }],
        }),
      /not a list/,
    );
  });

  it('reads every app of the organisation, not only the declared ones', () => {
    const calls = [];
    const capture = captureFlyOrganisation({
      capturedAt: '2026-12-07T09:00:00Z',
      runJson: (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'apps') {
          return [
            { Name: 'declared-app', Organization: { Slug: 'personal' } },
            { Name: 'undeclared-app', Organization: { Slug: 'personal' } },
          ];
        }
        if (args[0] === 'machines') {
          return [providerMachine()];
        }
        return [providerAllocation()];
      },
    });

    assert.deepEqual(
      capture.apps.map((app) => app.name),
      ['declared-app', 'undeclared-app'],
    );
    assert.equal(capture.organisation, 'personal');
    assert.equal(calls.filter((call) => call.startsWith('machines list')).length, 2);
    assert.equal(calls.filter((call) => call.startsWith('ips list')).length, 2);
  });

  it('refuses an app list it could not read', () => {
    assert.throws(
      () =>
        captureFlyOrganisation({
          runJson: () => [],
        }),
      /returned no app names/,
    );
  });

  it('refuses to write a capture inside a git working tree', () => {
    const originalError = console.error;
    const errors = [];
    console.error = (message) => errors.push(String(message));
    let code;
    try {
      code = main(['capture', '--out', `${process.cwd()}/infra/cloud/capture.json`]);
    } finally {
      console.error = originalError;
    }

    assert.equal(code, 2);
    assert.ok(errors.join('\n').includes('inside the git working tree'));
  });

  it('knows which paths are inside a repository and which are not', () => {
    assert.ok(findGitRoot(`${process.cwd()}/infra/cloud/capture.json`));
    // The filesystem root has no repository above it. (`os.tmpdir()` is not
    // usable here: this host points it INSIDE the workspace repository.)
    assert.equal(findGitRoot('/capture.json'), null);
  });
});

describe('right-size-fly: the pricing projection', () => {
  it('prices a Machine the capture sized from the older provider shape', () => {
    const capture = {
      organisation: 'sindustries',
      capturedAt: CAPTURED_AT,
      apps: [
        {
          name: 'sindustries-platform-production',
          machines: [
            {
              id: '8d99670f11de08',
              state: 'started',
              config: {
                metadata: { fly_process_group: 'platform' },
                process_groups: [
                  { name: 'platform', type: 'app', memory_mb: 2048, cpus: 1, cpu_kind: 'shared' },
                ],
              },
            },
          ],
          egress: { allocations: [] },
        },
      ],
    };

    const projection = projectCaptureForPricing(capture);
    const cost = estimateMonthlyCost(projection);

    assert.equal(projection.machines[0].memoryMb, 2048);
    assert.equal(cost.compute.status, 'priced');
    assert.equal(cost.compute.items[0].memoryMb, 2048);
  });
});

describe('right-size-fly: the candidate sizing config', () => {
  it('derives the production platform candidate at 1 GB and proves only the memory changed', () => {
    const { record, candidate } = buildCandidateConfig({ surface: 'platform', memoryMb: 1024 });

    assert.equal(record.onlyVmMemoryChanged, true);
    assert.equal(record.refusal, null);
    assert.equal(record.baselineMemoryMb, 2048);
    assert.equal(record.candidateMemoryMb, 1024);
    assert.equal(record.app, 'sindustries-platform-production');
    assert.equal(record.environment, 'production');
    assert.ok(record.changedLines.length > 0);
    for (const change of record.changedLines) {
      assert.match(change.candidate, /^(memory|memory_mb)\s*=/);
      assert.match(change.baseline, /^(memory|memory_mb)\s*=/);
    }
    assert.match(candidate, /memory = '1024mb'/);
    assert.match(candidate, /memory_mb = 1024/);
    // The CPU shape and the rest of the production topology are untouched.
    assert.match(candidate, /cpu_kind = 'shared'/);
    assert.match(candidate, /cpus = 1/);
    assert.match(candidate, /app = 'sindustries-platform-production'/);
    assert.match(candidate, /strategy = 'canary'/);
  });

  it('derives the production health-probe candidate at 256 MB', () => {
    const { record, candidate } = buildCandidateConfig({
      surface: 'health-probe',
      memoryMb: 256,
    });

    assert.equal(record.onlyVmMemoryChanged, true);
    assert.equal(record.baselineMemoryMb, 512);
    assert.equal(record.candidateMemoryMb, 256);
    assert.equal(record.app, 'sindustries-health-probe-production');
    assert.match(candidate, /memory = '256mb'/);
    assert.match(candidate, /memory_mb = 256/);
  });

  it('names the rollback: the committed overlay is the only source of the size', () => {
    const { record } = buildCandidateConfig({ surface: 'platform', memoryMb: 1024 });
    assert.equal(record.rollback.overlay, 'infra/cloud/fly/platform.production.overlay.toml');
  });

  it('refuses an unknown surface and a size that is not a whole number of MB', () => {
    assert.throws(
      () => buildCandidateConfig({ surface: 'gymtrack', memoryMb: 512 }),
      /unknown surface "gymtrack"/,
    );
    assert.throws(
      () => buildCandidateConfig({ surface: 'platform', memoryMb: 0 }),
      /not a Fly VM size/,
    );
  });

  it('refuses a difference that is not a VM memory line', () => {
    const baseline = "app = 'a'\n[[vm]]\n  memory = '2gb'\n";
    const candidate = "app = 'b'\n[[vm]]\n  memory = '2gb'\n";
    const diff = diffVmMemoryOnly(baseline, candidate);

    assert.equal(diff.ok, false);
    assert.match(diff.reason, /not a VM memory line/);
  });

  it('refuses a difference outside the [[vm]] block even when it looks like a memory', () => {
    const baseline = "[env]\n  MEMORY = '2gb'\n";
    const candidate = "[env]\n  MEMORY = '1gb'\n";
    const diff = diffVmMemoryOnly(baseline, candidate);

    assert.equal(diff.ok, false);
  });

  it('reads the surfaces from the environment manifest, not from a copy', () => {
    const surfaces = candidateSurfaces('production');
    assert.equal(surfaces.platform.overlay, 'infra/cloud/fly/platform.production.overlay.toml');
    assert.equal(
      surfaces['health-probe'].overlay,
      'infra/cloud/observability/health-probe/fly.production.overlay.toml',
    );
  });

  it('writes a candidate config owner-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-fly-candidate-'));
    const path = writeCandidateConfig(join(dir, 'candidate.fly.toml'), 'app = \'x\'\n');

    assert.equal(readFileSync(path, 'utf8'), "app = 'x'\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it('refuses to write a candidate config inside a git working tree', () => {
    const originalError = console.error;
    const errors = [];
    console.error = (message) => errors.push(String(message));
    let code;
    try {
      code = main([
        'candidate-config',
        '--surface',
        'platform',
        '--memory-mb',
        '1024',
        '--out',
        `${process.cwd()}/infra/cloud/candidate.production.fly.toml`,
      ]);
    } finally {
      console.error = originalError;
    }

    assert.equal(code, 2);
    assert.ok(errors.join('\n').includes('inside the git working tree'));
  });
});

describe('right-size-fly: the reconciliation', () => {
  const CAPTURE = {
    organisation: 'personal',
    capturedAt: '2026-12-07T09:03:50Z',
    apps: [
      {
        name: 'platform-production',
        machines: [
          {
            id: 'm-running',
            app: 'platform-production',
            state: 'started',
            config: {
              guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 },
              metadata: { fly_process_group: 'platform', fly_release_id: 'rel_1' },
            },
          },
          {
            id: 'm-stopped',
            app: 'platform-production',
            state: 'stopped',
            config: {
              guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 },
              metadata: { fly_process_group: 'platform', fly_release_id: 'rel_1' },
            },
          },
        ],
        egress: {
          addresses: ['203.0.113.7'],
          allocations: [{ id: 'a1', address: '203.0.113.7', type: 'egress_v4' }],
        },
      },
    ],
  };
  const TOPOLOGY = {
    apps: {
      'platform-production': { processGroups: [{ name: 'platform', memoryMb: 2048 }] },
    },
  };

  it('prices the live topology and separates compute from account eligibility', () => {
    const record = buildReconciliation({ capture: CAPTURE, topology: TOPOLOGY, generatedAt: NOW.toISOString() });

    assert.equal(record.totals.apps, 1);
    assert.equal(record.totals.machines, 2);
    assert.equal(record.totals.startedMachines, 1);
    assert.equal(record.totals.stoppedMachines, 1);
    assert.equal(record.totals.staticEgressAllocations, 1);
    assert.equal(record.totals.liveMemoryMb, 2048);
    assert.equal(record.cost.compute.usd, 12.69);
    assert.equal(record.cost.floorUsd, 16.29);
    assert.equal(record.eligibility.compute.status, 'ineligible');
    assert.equal(record.eligibility.account.status, 'ineligible');
    assert.ok(record.eligibility.account.reasons.join(' ').includes('static egress'));
  });

  it('keeps the raw egress address out of the record', () => {
    const record = buildReconciliation({ capture: CAPTURE, topology: TOPOLOGY });

    assert.equal(JSON.stringify(record).includes('203.0.113.7'), false);
    assert.equal(record.apps[0].egress.allocationCount, 1);
  });

  it('does not price the egress of an app the capture could not read at zero', () => {
    const capture = {
      ...CAPTURE,
      apps: [{ name: 'platform-production', machines: CAPTURE.apps[0].machines }],
    };
    const record = buildReconciliation({ capture, topology: TOPOLOGY });

    assert.equal(record.apps[0].egress.read, false);
    assert.deepEqual(record.totals.unreadEgressApps, ['platform-production']);
    assert.equal(record.cost.egress.status, 'unresolved');
    assert.ok(record.eligibility.account.reasons.join(' ').includes('unread'));
  });

  it('will not show an account as free while its egress was not read', () => {
    const capture = {
      ...CAPTURE,
      apps: [
        {
          name: 'platform-production',
          machines: [
            {
              id: 'm-1',
              app: 'platform-production',
              state: 'started',
              config: { guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 } },
            },
          ],
        },
      ],
    };
    const topology = {
      apps: {
        'platform-production': { processGroups: [{ name: 'platform', memoryMb: 256 }] },
      },
    };
    const record = buildReconciliation({ capture, topology });

    assert.equal(record.cost.compute.usd, 2.19);
    assert.equal(record.cost.egress.status, 'unresolved');
    assert.equal(record.eligibility.compute.status, 'eligible');
    assert.equal(record.eligibility.account.status, 'unresolved');
    assert.ok(record.eligibility.account.reasons.join(' ').includes('unread'));
  });

  it('keeps an unread egress section out of the floor instead of pricing it at zero', () => {
    const capture = {
      ...CAPTURE,
      apps: [{ name: 'platform-production', machines: CAPTURE.apps[0].machines }],
    };
    const record = buildReconciliation({ capture, topology: TOPOLOGY });

    assert.equal(record.cost.floorUsd, 12.69);
  });

  it('carries the billing summary in the evidence document and in the reconciliation, and they agree', () => {
    const record = buildReconciliation({ capture: CAPTURE, topology: TOPOLOGY, generatedAt: NOW.toISOString() });
    const evidence = buildInventory({ capture: CAPTURE, topology: TOPOLOGY });

    assert.ok(evidence.billing);
    assert.deepEqual(evidence.billing, record.billing);
    assert.equal(record.billing.freeTierStatus, 'ineligible');
    assert.equal(record.billing.freeTierEligible, false);
    assert.equal(record.billing.beforeMonthly, 16.29);
    assert.equal(record.billing.beforeMonthlyKind, 'floor');
    assert.equal(record.billing.lines.compute.usd, 12.69);
    assert.equal(record.billing.lines.egress.usd, 3.6);
    assert.equal(record.billing.period, null);
    assert.equal(record.billing.afterMonthly, null);
  });

  it('does not answer the free-tier question for an account whose egress was not read', () => {
    const capture = {
      ...CAPTURE,
      apps: [
        {
          name: 'platform-production',
          machines: [
            {
              id: 'm-1',
              app: 'platform-production',
              state: 'started',
              config: { guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 } },
            },
          ],
        },
      ],
    };
    const topology = {
      apps: {
        'platform-production': { processGroups: [{ name: 'platform', memoryMb: 256 }] },
      },
    };
    const record = buildReconciliation({ capture, topology });

    assert.equal(record.cost.compute.usd, 2.19);
    assert.equal(record.billing.lines.egress.status, 'unresolved');
    assert.equal(record.billing.lines.egress.usd, null);
    assert.equal(record.billing.freeTierStatus, 'unresolved');
    assert.equal(record.billing.freeTierEligible, null);
    assert.ok(record.billing.blockers.join(' ').includes('unread'));
  });

  it('reports the stopped Machine of a declared app as rollback material, not as a candidate', () => {
    const record = buildReconciliation({ capture: CAPTURE, topology: TOPOLOGY });
    const differences = record.apps[0].differences.join(' ');

    assert.ok(differences.includes('rollback material'));
    assert.equal(record.apps[0].classifications.stale, 0);
    assert.equal(record.apps[0].classifications['declared-runtime'], 1);
    assert.equal(record.apps[0].classifications.unknown, 1);
  });

  it('does not report an egress difference for an app that holds only plan-included addresses', () => {
    const record = buildReconciliation({
      capture: {
        ...CAPTURE,
        apps: [
          {
            name: 'platform-production',
            machines: CAPTURE.apps[0].machines,
            egress: {
              addresses: ['203.0.113.7'],
              allocations: [{ id: 'a1', address: '203.0.113.7', type: 'shared_v4' }],
            },
          },
        ],
      },
      topology: TOPOLOGY,
    });

    const differences = record.apps[0].differences.join(' ');
    assert.ok(!differences.includes('the egress of'));
    assert.equal(record.apps[0].egress.decision, 'retain');
  });

  it('still reports an egress difference for an app whose static egress is unresolved', () => {
    const record = buildReconciliation({ capture: CAPTURE, topology: TOPOLOGY });

    assert.ok(record.apps[0].differences.join(' ').includes('the egress of'));
  });

  it('refuses to plan the deallocation of an app that holds no static egress allocation', () => {
    const evidence = buildInventory({
      capture: {
        organisation: 'sindustries-test',
        capturedAt: CAPTURED_AT,
        apps: [
          {
            name: 'sindustries-platform-production',
            machines: [],
            egress: {
              addresses: ['203.0.113.7'],
              allocations: [{ id: 'a1', address: '203.0.113.7', type: 'shared_v4' }],
            },
          },
        ],
      },
      topology: { apps: {} },
    });

    const result = planEgressDeallocation({
      evidence,
      appName: 'sindustries-platform-production',
      preflight: { ok: true, nonce: 'nonce', environment: 'production' },
      nonce: 'nonce',
      environment: 'production',
    });

    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('egress-nothing-to-deallocate'));
  });

  it('names a stopped Machine of an undeclared app as a removal candidate', () => {
    const record = buildReconciliation({
      capture: {
        ...CAPTURE,
        apps: [
          {
            name: 'retired-app',
            machines: [
              {
                id: 'm-orphan',
                app: 'retired-app',
                state: 'stopped',
                config: { guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 512 } },
              },
            ],
            egress: { addresses: [], allocations: [] },
          },
        ],
      },
      topology: TOPOLOGY,
    });

    assert.equal(record.apps[0].classifications.stale, 1);
    assert.ok(record.apps[0].differences.join(' ').includes('removal candidate'));
  });

  it('writes the reconciliation record through the CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-fly-reconcile-'));
    const capturePath = join(dir, 'capture.json');
    const topologyPath = join(dir, 'topology.json');
    const outPath = join(dir, 'reconciliation.json');
    writeFileSync(capturePath, JSON.stringify(CAPTURE));
    writeFileSync(topologyPath, JSON.stringify(TOPOLOGY));

    const code = main([
      'reconcile',
      '--capture',
      capturePath,
      '--topology',
      topologyPath,
      '--out',
      outPath,
      '--now',
      NOW.toISOString(),
    ]);

    assert.equal(code, 0);
    const record = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(record.cost.compute.usd, 12.69);
    assert.equal(record.generatedAt, NOW.toISOString());
  });
});

describe('right-size-fly: the derived topology', () => {
  const DERIVED_CAPTURE = {
    organisation: 'personal',
    capturedAt: '2026-12-07T09:03:50Z',
    apps: [
      {
        name: 'sindustries-platform-production',
        machines: [
          {
            id: 'm-running',
            app: 'sindustries-platform-production',
            state: 'started',
            config: {
              guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 },
              metadata: { fly_process_group: 'platform', fly_release_id: 'rel_1' },
            },
          },
        ],
        egress: { addresses: [], allocations: [] },
      },
    ],
  };
  const FILE_TOPOLOGY = {
    apps: {
      'sindustries-platform-production': {
        processGroups: [{ name: 'platform', memoryMb: 2048 }],
      },
    },
  };

  it('derives the declared topology from the committed configuration', () => {
    const { topology, source } = resolveTopologyInput('derived');

    assert.equal(source.kind, 'derived');
    assert.ok(source.derivedFrom.includes('infra/cloud/fly/platform.fly.toml'));
    assert.ok(
      source.derivedFrom.includes('services/gymtrack-mcp/fly.toml'),
      'the standalone app config is one of the sources',
    );
    assert.equal(
      topology.apps['sindustries-platform-production'].processGroups[0].memoryMb,
      2048,
    );
    assert.equal(topology.apps['gymtrack-mcp'].processGroups[0].memoryMb, 1024);
  });

  it('still accepts a topology file, and says where the topology came from', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-topology-'));
    const topologyPath = join(dir, 'topology.json');
    writeFileSync(topologyPath, JSON.stringify(FILE_TOPOLOGY));

    const { topology, source } = resolveTopologyInput(topologyPath);
    assert.equal(source.kind, 'file');
    assert.equal(source.path, topologyPath);
    assert.deepEqual(topology, FILE_TOPOLOGY);
  });

  it('refuses an empty topology input rather than reading nothing as empty', () => {
    assert.throws(() => resolveTopologyInput(''), /topology input is required/);
  });

  it('reconciles against the derived topology and records that it did', () => {
    const dir = mkdtempSync(join(tmpdir(), 'right-size-derived-'));
    const capturePath = join(dir, 'capture.json');
    const outPath = join(dir, 'reconciliation.json');
    writeFileSync(capturePath, JSON.stringify(DERIVED_CAPTURE));

    const code = main([
      'reconcile',
      '--capture',
      capturePath,
      '--topology',
      'derived',
      '--out',
      outPath,
      '--now',
      NOW.toISOString(),
    ]);

    assert.equal(code, 0);
    const record = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(record.topologySource.kind, 'derived');
    assert.ok(record.topologySource.derivedFrom.length > 0);
    assert.equal(record.apps[0].declared, true);
  });
});

/**
 * The staging scope: the same shape, the other environment.
 */
const STAGING_SCOPE = {
  environment: 'staging',
  apps: ['sindustries-platform-staging', 'sindustries-health-probe-staging'],
  otherEnvironment: 'production',
  otherApps: ['sindustries-platform-production', 'sindustries-health-probe-production'],
};

/**
 * An evidence document that also holds a staging app, so the scope has
 * something to refuse.
 */
function makeStagingEvidence() {
  const evidence = makeEvidence();
  return {
    ...evidence,
    apps: [
      ...evidence.apps,
      {
        name: 'sindustries-platform-staging',
        declared: true,
        machines: [
          {
            id: 'machine-staging',
            app: 'sindustries-platform-staging',
            state: 'stopped',
            release: 'rel-staging',
            processGroup: 'platform',
            memoryMb: 2048,
            classification: 'stale',
            evidence: ['the app is declared and the machine is stopped'],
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
    ],
  };
}

describe('right-size-fly: the environment scope', () => {
  it('refuses a change that names no environment', () => {
    const result = evaluatePreflight({
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
      scope: PRODUCTION_SCOPE,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('environment-implicit'));
  });

  it('refuses an environment it cannot read', () => {
    const result = evaluatePreflight({
      environment: 'prodution',
      scope: null,
      scopeError: 'unknown environment "prodution" — expected one of production or staging',
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('environment-unknown'));
  });

  it('refuses a scope it cannot read rather than assuming an empty one', () => {
    const result = evaluatePreflight({
      environment: 'production',
      scope: null,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('environment-unreadable'));
  });

  it('refuses a target that belongs to the other environment', () => {
    const result = evaluatePreflight({
      environment: 'production',
      scope: PRODUCTION_SCOPE,
      evidence: makeStagingEvidence(),
      target: { kind: 'machine', id: 'machine-staging' },
      now: NOW,
      rollback: STAGING_ROLLBACK,
      health: HEALTH,
    });
    assert.equal(result.ok, false);
    assert.deepEqual(codes(result), ['environment-mismatch']);
  });

  it('binds the nonce to the environment, so a nonce cannot cross over', () => {
    const production = evaluatePreflight({
      environment: 'production',
      scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    const staging = evaluatePreflight({
      environment: 'staging',
      scope: STAGING_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    assert.equal(production.ok, true, JSON.stringify(production.blockers));
    assert.equal(staging.ok, true, JSON.stringify(staging.blockers));
    assert.notEqual(production.nonce, staging.nonce);
  });

  it('refuses a plan whose environment disagrees with its preflight', () => {
    const preflight = evaluatePreflight({
      environment: 'production',
      scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    const result = planMachineDeletion({
      environment: 'staging',
      evidence: makeEvidence(),
      machineId: 'machine-stale',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('environment-mismatch'));
  });

  it('records the environment in the plan it authorises', () => {
    const preflight = evaluatePreflight({
      environment: 'production',
      scope: PRODUCTION_SCOPE,
      evidence: makeEvidence(),
      target: { kind: 'machine', id: 'machine-stale' },
      now: NOW,
      rollback: ROLLBACK,
      health: HEALTH,
    });
    const result = planMachineDeletion({
      environment: 'production',
      evidence: makeEvidence(),
      machineId: 'machine-stale',
      preflight,
      nonce: preflight.nonce,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.equal(result.plan.environment, 'production');
  });

  it('refuses a CLI preflight that names no environment', () => {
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
    } finally {
      process.stdout.write = originalWrite;
    }
    assert.equal(code, 1);
    assert.ok(chunks.join('').includes('environment-implicit'));
  });
});

describe('right-size-fly: the read-only fly guard', () => {
  it('reads the three commands the capture needs', () => {
    assert.deepEqual([...READ_ONLY_FLY_COMMANDS], ['apps list', 'machines list', 'ips list']);
    assert.equal(isReadOnlyFlyCommand(['apps', 'list', '--json']), true);
    assert.equal(isReadOnlyFlyCommand(['machines', 'list', '--app', 'x', '--json']), true);
    assert.equal(isReadOnlyFlyCommand(['ips', 'list', '--app', 'x', '--json']), true);
  });

  it('refuses every fly command that could mutate the provider', () => {
    const mutating = [
      ['machines', 'delete', 'abc'],
      ['machines', 'stop', 'abc'],
      ['ips', 'release', 'abc'],
      ['ips', 'allocate', '--app', 'x'],
      ['apps', 'create', 'x'],
      ['apps', 'destroy', 'x'],
      ['deploy'],
      ['scale', 'vm', '1'],
      ['restart', 'app'],
      ['destroy', 'app'],
      ['secrets', 'set', 'K=V'],
      ['apps'],
    ];
    for (const args of mutating) {
      assert.equal(
        isReadOnlyFlyCommand(args),
        false,
        `\`fly ${args.join(' ')}\` must not be treated as a read`,
      );
      assert.throws(
        () => assertReadOnlyFlyCommand(args),
        /refusing to run/,
        `\`fly ${args.join(' ')}\` must be refused`,
      );
    }
  });

  it('does not start the process when it refuses the command', () => {
    let calls = 0;
    const exec = () => {
      calls += 1;
      return '[]';
    };
    assert.throws(() => runFlyJson(['machines', 'delete', 'abc'], exec), /refusing to run/);
    assert.equal(calls, 0, 'a refused command must never reach the process');
  });

  it('runs a read-only command through the runner', () => {
    let seen = null;
    const exec = (binary, args) => {
      seen = [binary, args];
      return JSON.stringify([{ Name: 'app' }]);
    };
    const parsed = runFlyJson(['apps', 'list', '--json'], exec);
    assert.deepEqual(seen, ['fly', ['apps', 'list', '--json']]);
    assert.deepEqual(parsed, [{ Name: 'app' }]);
  });

  it('reaches the provider only through the guarded runner', () => {
    const source = readFileSync(new URL('../right-size-fly.mjs', import.meta.url), 'utf8');
    const runnerStart = source.indexOf('export function runFlyJson');
    const runnerEnd = source.indexOf('\nexport ', runnerStart + 10);
    assert.ok(runnerStart > 0 && runnerEnd > runnerStart, 'the guarded runner must be present');
    const outside = source.slice(0, runnerStart) + source.slice(runnerEnd);
    for (const forbidden of ['execFileSync(', 'execSync(', 'spawnSync(', 'spawn(', 'fork(']) {
      assert.equal(
        outside.includes(forbidden),
        false,
        `\`${forbidden}\` outside runFlyJson would reach the provider outside the guard`,
      );
    }
    assert.equal(/\bfetch\s*\(/.test(source), false, 'the tool has no HTTP write path');
    assert.equal(/method\s*:/.test(source), false, 'the tool has no HTTP request method');
  });
});

/**
 * The operator runbook is the only map an operator has of what can refuse
 * a change. Slice 18 added a refusal (`egress-nothing-to-deallocate`) and
 * `nonce-mismatch` had never been named either — so the tool could refuse
 * for reasons the runbook does not mention. A refusal the operator is
 * never told about is a refusal the operator cannot act on.
 *
 * So the two sides are CHECKED against each other, in both directions:
 * every refusal the code can emit is named in the runbook's guard section,
 * and every refusal the runbook names is one the code can still emit.
 *
 * The source of truth is the CODE (the refusal sites themselves), not a
 * hand-maintained list: a registry of codes is a second source of truth,
 * and it drifts from the emission sites exactly like the runbook did.
 */
describe('right-size-fly: the operator runbook keeps up with the refusals', () => {
  const CODE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

  const cliSource = () => readFileSync(new URL('../right-size-fly.mjs', import.meta.url), 'utf8');
  const platformSource = () =>
    readFileSync(new URL('../../platform/fly-right-sizing.mjs', import.meta.url), 'utf8');
  const runbookSource = () =>
    readFileSync(new URL('../../../../docs/runbooks/fly-right-sizing.md', import.meta.url), 'utf8');

  /** Every refusal code the code can emit. */
  const emittedCodes = () => {
    const codes = new Set();
    for (const source of [cliSource(), platformSource()]) {
      for (const match of source.matchAll(/blocker\(\s*'([^']+)'/g)) {
        if (CODE.test(match[1])) codes.add(match[1]);
      }
      for (const match of source.matchAll(/code:\s*'([^']+)'/g)) {
        if (CODE.test(match[1])) codes.add(match[1]);
      }
    }
    return codes;
  };

  /** Every refusal code the runbook's guard section names. */
  const documentedCodes = () => {
    const text = runbookSource();
    const start = text.indexOf('## 3. The guards');
    assert.ok(start > 0, 'the runbook must carry the guards section');
    const section = text.slice(start).split(/\n## /, 1)[0];
    const codes = new Set();
    for (const match of section.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)) {
      if (CODE.test(match[1])) codes.add(match[1]);
    }
    return codes;
  };

  it('names every refusal the tool can emit', () => {
    const missing = [...emittedCodes()]
      .filter((code) => !documentedCodes().has(code))
      .sort();
    assert.deepEqual(
      missing,
      [],
      `the operator runbook does not name these refusals: ${missing.join(', ')}`,
    );
  });

  it('does not name a refusal the tool can no longer emit', () => {
    const stale = [...documentedCodes()]
      .filter((code) => !emittedCodes().has(code))
      .sort();
    assert.deepEqual(
      stale,
      [],
      `the operator runbook names refusals the tool cannot emit: ${stale.join(', ')}`,
    );
  });

  it('passes every refusal code as a literal, so the check can see it', () => {
    const sites = [...cliSource().matchAll(/blocker\(/g)].map((match) =>
      cliSource().slice(match.index, match.index + 40),
    );
    const nonLiteral = sites.filter(
      (site) =>
        !/^blocker\(\s*'/.test(site) &&
        !/^blocker\(code,/.test(site) &&
        !/^blocker\(entry\.code/.test(site),
    );
    assert.deepEqual(
      nonLiteral,
      [],
      'a refusal code must be a literal, or the runbook check cannot see it',
    );

    const platform = platformSource();
    const codeSites = [...platform.matchAll(/code:\s*/g)].map((match) =>
      platform.slice(match.index, match.index + 30),
    );
    const nonLiteralCodes = codeSites.filter(
      (site) => !/^code:\s*'/.test(site) && !/^code:\s*string/.test(site),
    );
    assert.deepEqual(
      nonLiteralCodes,
      [],
      'a refusal code must be a literal, or the runbook check cannot see it',
    );
  });

  it('names the two refusals the tool had never documented', () => {
    const documented = documentedCodes();
    assert.ok(
      documented.has('egress-nothing-to-deallocate'),
      'the refusal slice 18 added must be named for the operator',
    );
    assert.ok(documented.has('nonce-mismatch'), 'the confirmation-nonce refusal must be named');
  });
});
