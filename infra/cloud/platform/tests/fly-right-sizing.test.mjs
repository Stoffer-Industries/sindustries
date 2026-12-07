#!/usr/bin/env node
/**
 * fly-right-sizing.test.mjs — contract tests for the Fly right-sizing
 * provider parsing and redaction layer (task 2de2673e, "Right-size Fly
 * infrastructure", Slice 1).
 *
 * The right-sizing task may only ever DELETE or RESIZE a production
 * Machine on evidence. This module is the layer that decides what the
 * evidence says, so its failure modes matter more than its convenience:
 *
 *   1. UNREADABLE IS NEVER EMPTY. A payload the module cannot understand
 *      must classify as "unknown"/"unresolved", never as "nothing to
 *      clean up". A Machine that fails to parse is DROPPED from the
 *      machine list, so the caller must be able to see that the count
 *      shrank — otherwise an inventory silently under-reports the
 *      organisation and the operator cleans up the wrong thing.
 *   2. STATE IS NOT STALENESS PROOF. "Stopped" alone never makes a
 *      Machine a cleanup candidate. A stopped Machine of a DECLARED app
 *      is rollback material, and it classifies as unknown. Only a
 *      Machine that is both stopped AND outside the declared topology is
 *      a candidate, and a running Machine is never one.
 *   3. THE EVIDENCE CARRIES NO ADDRESS. The artifact is committed and
 *      pasted into public task comments, so addresses are reduced to
 *      fingerprints by the shared egress-allowlist-facts module, and the
 *      artifact is refused outright if a raw address survives into it.
 *
 * No secret value appears in this file: every fixture is obviously fake.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/fly-right-sizing.test.mjs
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EVIDENCE_SCHEMA_VERSION,
  EGRESS_DECISION,
  MACHINE_CLASSIFICATION,
  assertNoRawAddress,
  assertRightSizingEvidence,
  buildRightSizingEvidence,
  classifyFlyMachine,
  cleanupCandidates,
  findRawAddress,
  isCleanupCandidate,
  isRemovableClassification,
  parseFlyMachine,
  parseFlyMachines,
  redactEgressAllocation,
} from '../fly-right-sizing.mjs';
import { ipFingerprint } from '../egress-allowlist-facts.mjs';

const DECLARED_APP = 'sindustries-platform';

/**
 * The declared topology used by the classification fixtures: one declared
 * app with one app process group of 1024 MB.
 */
const TOPOLOGY = {
  apps: {
    [DECLARED_APP]: {
      processGroups: [{ name: 'app', memoryMb: 1024 }],
    },
  },
};

/**
 * A provider Machine payload.
 *
 * @param {object} overrides
 * @returns {object}
 */
function machinePayload(overrides = {}) {
  return {
    id: 'e07c9f1a2b3c4d',
    app: DECLARED_APP,
    state: 'started',
    release_id: 'v_1a2b3c',
    created_at: '2026-11-01T00:00:00Z',
    image_ref: 'registry.fly.io/app:img_1234',
    config: {
      process_groups: [
        { name: 'console', type: 'console', memory_mb: 256 },
        { name: 'app', type: 'app', memory_mb: 1024 },
      ],
    },
    ...overrides,
  };
}

describe('parseFlyMachine', () => {
  it('reads the app process group, not the console group', () => {
    const machine = parseFlyMachine(machinePayload());

    assert.equal(machine.id, 'e07c9f1a2b3c4d');
    assert.equal(machine.app, DECLARED_APP);
    assert.equal(machine.processGroup, 'app');
    assert.equal(machine.memoryMb, 1024);
    assert.equal(machine.state, 'started');
  });

  it('refuses a payload with no provider id', () => {
    // An evidence record that names no object proves nothing about it.
    assert.equal(parseFlyMachine({ app: DECLARED_APP, state: 'started' }), null);
  });

  it('refuses a payload that is not an object', () => {
    assert.equal(parseFlyMachine(null), null);
    assert.equal(parseFlyMachine('a machine'), null);
  });

  it('reports an unreadable memory as unknown rather than zero', () => {
    const machine = parseFlyMachine(
      machinePayload({ config: { process_groups: [{ name: 'app', type: 'app' }] } }),
    );

    assert.equal(machine.memoryMb, null);
  });

  it('drops unreadable entries but keeps the readable ones', () => {
    const parsed = parseFlyMachines([
      machinePayload(),
      { app: DECLARED_APP, state: 'started' },
      machinePayload({ id: 'second' }),
    ]);

    assert.equal(parsed.length, 2);
    assert.deepEqual(
      parsed.map((machine) => machine.id),
      ['e07c9f1a2b3c4d', 'second'],
    );
  });
});

describe('classifyFlyMachine', () => {
  it('calls the declared runtime of a declared app a declared runtime', () => {
    const machine = parseFlyMachine(machinePayload());
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.equal(classification, MACHINE_CLASSIFICATION.DECLARED_RUNTIME);
    assert.equal(isRemovableClassification(classification), false);
  });

  it('calls a running Machine of a declared app that does not match the shape a canary', () => {
    const machine = parseFlyMachine(
      machinePayload({ config: { process_groups: [{ name: 'app', type: 'app', memory_mb: 2048 }] } }),
    );
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.equal(classification, MACHINE_CLASSIFICATION.CANARY);
    // A canary that is still running is serving something.
    assert.equal(isCleanupCandidate({ classification, state: machine.state }), false);
  });

  it('does not call a stopped Machine of a declared app stale', () => {
    const machine = parseFlyMachine(machinePayload({ state: 'stopped' }));
    const { classification, evidence } = classifyFlyMachine(machine, TOPOLOGY);

    // A stopped Machine of a live app is rollback material.
    assert.equal(classification, MACHINE_CLASSIFICATION.UNKNOWN);
    assert.equal(isCleanupCandidate({ classification, state: 'stopped' }), false);
    assert.match(evidence.join(' '), /rollback material/);
  });

  it('calls a stopped Machine of an undeclared app stale', () => {
    const machine = parseFlyMachine(machinePayload({ app: 'retired-service', state: 'stopped' }));
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.equal(classification, MACHINE_CLASSIFICATION.STALE);
    assert.equal(isCleanupCandidate({ classification, state: 'stopped' }), true);
  });

  it('does not call a running Machine of an undeclared app stale', () => {
    const machine = parseFlyMachine(machinePayload({ app: 'undeclared-but-running' }));
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.equal(classification, MACHINE_CLASSIFICATION.UNKNOWN);
    assert.equal(isCleanupCandidate({ classification, state: 'started' }), false);
  });

  it('does not classify a Machine whose state is unreadable', () => {
    const machine = parseFlyMachine(machinePayload({ state: 'weird-new-state' }));
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.equal(classification, MACHINE_CLASSIFICATION.UNKNOWN);
  });

  it('never classifies a declared-runtime Machine as removable', () => {
    const machine = parseFlyMachine(machinePayload({ state: 'stopped' }));
    const { classification } = classifyFlyMachine(machine, TOPOLOGY);

    assert.notEqual(classification, MACHINE_CLASSIFICATION.DECLARED_RUNTIME);
  });
});

describe('redactEgressAllocation', () => {
  const ADDRESS_A = '203.0.113.10';
  const ADDRESS_B = '203.0.113.11';

  it('reduces addresses to fingerprints and never returns the address', () => {
    const result = redactEgressAllocation({ app: DECLARED_APP, addresses: [ADDRESS_A] });

    assert.deepEqual(result.fingerprints, [ipFingerprint(ADDRESS_A)]);
    assert.equal(JSON.stringify(result).includes(ADDRESS_A), false);
  });

  it('retains an allocation whose address is allowlisted', () => {
    const result = redactEgressAllocation(
      { app: DECLARED_APP, addresses: [ADDRESS_A] },
      { allowlistedFingerprints: [ipFingerprint(ADDRESS_A)] },
    );

    assert.equal(result.decision, EGRESS_DECISION.RETAIN);
  });

  it('leaves an allocation unresolved when no owner confirmed it unused', () => {
    const result = redactEgressAllocation(
      { app: DECLARED_APP, addresses: [ADDRESS_A] },
      { ownersByFingerprint: { [ipFingerprint(ADDRESS_A)]: 'neon-production' } },
    );

    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
  });

  it('leaves an allocation unresolved when it has no declared owner', () => {
    const result = redactEgressAllocation(
      { app: DECLARED_APP, addresses: [ADDRESS_A] },
      { confirmedUnusedFingerprints: [ipFingerprint(ADDRESS_A)] },
    );

    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
  });

  it('deallocates only when nothing is allowlisted and every owner confirmed', () => {
    const result = redactEgressAllocation(
      { app: DECLARED_APP, addresses: [ADDRESS_A, ADDRESS_B] },
      {
        ownersByFingerprint: {
          [ipFingerprint(ADDRESS_A)]: 'neon-production',
          [ipFingerprint(ADDRESS_B)]: 'upstash',
        },
        confirmedUnusedFingerprints: [ipFingerprint(ADDRESS_A), ipFingerprint(ADDRESS_B)],
      },
    );

    assert.equal(result.decision, EGRESS_DECISION.DEALLOCATE);
    assert.deepEqual(result.owners, ['neon-production', 'upstash']);
  });

  it('does not call an allocation with no readable address deallocable', () => {
    const result = redactEgressAllocation({ app: DECLARED_APP, addresses: [] });

    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
  });
});

describe('findRawAddress', () => {
  it('finds an IPv4 literal', () => {
    assert.equal(findRawAddress('egress 203.0.113.10 allocated'), '203.0.113.10');
  });

  it('finds an IPv6 literal', () => {
    assert.equal(findRawAddress('egress 2a09:8280:1:1:1:1:1:1 allocated'), '2a09:8280:1:1:1:1:1:1');
  });

  it('finds a compressed IPv6 literal', () => {
    assert.equal(findRawAddress('egress 2a09::1 allocated'), '2a09::1');
  });

  it('finds an address embedded in a larger string', () => {
    assert.equal(findRawAddress('ip=203.0.113.10'), '203.0.113.10');
    assert.equal(findRawAddress('ip:203.0.113.10'), '203.0.113.10');
  });

  it('does not flag an ISO timestamp', () => {
    // A timestamp is not an address, and a guard that flags it would
    // refuse every evidence document ever written.
    assert.equal(findRawAddress('capturedAt 2026-12-07T06:27:00.000Z'), null);
  });

  it('does not flag a MAC address, a version or ordinary prose', () => {
    assert.equal(findRawAddress('00:1b:44:11:3a:b7'), null);
    assert.equal(findRawAddress('version 1.2.3'), null);
    assert.equal(findRawAddress('the platform app serves the api and the worker'), null);
  });

  it('refuses a value that carries a raw address', () => {
    assert.throws(
      () => assertNoRawAddress({ note: 'allocated 203.0.113.10' }),
      /raw address/,
    );
  });
});

describe('evidence document', () => {
  const apps = [
    {
      name: DECLARED_APP,
      machines: [
        {
          id: 'e07c9f1a2b3c4d',
          classification: MACHINE_CLASSIFICATION.DECLARED_RUNTIME,
          state: 'started',
          removable: false,
        },
      ],
      egress: {
        decision: EGRESS_DECISION.RETAIN,
        fingerprints: ['fp-1'],
        allowlistedFingerprints: ['fp-1'],
      },
    },
  ];

  it('stamps the schema version', () => {
    const evidence = buildRightSizingEvidence({
      capturedAt: '2026-12-07T06:27:00.000Z',
      organisation: 'sindustries',
      apps,
    });

    assert.equal(evidence.schemaVersion, EVIDENCE_SCHEMA_VERSION);
  });

  it('refuses an evidence document that carries a raw address', () => {
    assert.throws(
      () =>
        buildRightSizingEvidence({
          capturedAt: '2026-12-07T06:27:00.000Z',
          organisation: 'sindustries',
          apps: [{ name: DECLARED_APP, machines: [], note: '203.0.113.10' }],
        }),
      /raw address/,
    );
  });

  it('refuses an evidence document of an unknown schema version', () => {
    assert.throws(
      () => assertRightSizingEvidence({ schemaVersion: 99, apps }),
      /schema version/,
    );
  });

  it('refuses an evidence document that marks a declared runtime removable', () => {
    assert.throws(
      () =>
        assertRightSizingEvidence({
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          apps: [
            {
              name: DECLARED_APP,
              machines: [
                {
                  id: 'e07c9f1a2b3c4d',
                  classification: MACHINE_CLASSIFICATION.DECLARED_RUNTIME,
                  state: 'started',
                  removable: true,
                },
              ],
            },
          ],
        }),
      /declared-runtime machine removable/,
    );
  });

  it('refuses an evidence document that marks a running machine removable', () => {
    assert.throws(
      () =>
        assertRightSizingEvidence({
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          apps: [
            {
              name: DECLARED_APP,
              machines: [
                {
                  id: 'e07c9f1a2b3c4d',
                  classification: MACHINE_CLASSIFICATION.CANARY,
                  state: 'started',
                  removable: true,
                },
              ],
            },
          ],
        }),
      /removable without a removable classification/,
    );
  });

  it('refuses an evidence document that deallocates an allowlisted allocation', () => {
    assert.throws(
      () =>
        assertRightSizingEvidence({
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          apps: [
            {
              name: DECLARED_APP,
              machines: [],
              egress: {
                decision: EGRESS_DECISION.DEALLOCATE,
                fingerprints: ['fp-1'],
                allowlistedFingerprints: ['fp-1'],
              },
            },
          ],
        }),
      /allowlisted egress allocation/,
    );
  });

  it('accepts a well-formed evidence document and lists only its candidates', () => {
    const evidence = buildRightSizingEvidence({
      capturedAt: '2026-12-07T06:27:00.000Z',
      organisation: 'sindustries',
      apps: [
        ...apps,
        {
          name: 'retired-service',
          machines: [
            {
              id: 'stale0000000001',
              classification: MACHINE_CLASSIFICATION.STALE,
              state: 'stopped',
              removable: true,
            },
          ],
        },
      ],
    });

    assert.doesNotThrow(() => assertRightSizingEvidence(evidence));

    const candidates = cleanupCandidates(evidence);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].id, 'stale0000000001');
    assert.equal(candidates[0].app, 'retired-service');
  });
});
