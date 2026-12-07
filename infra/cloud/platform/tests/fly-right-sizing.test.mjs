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
  evaluateRollback,
  findRawAddress,
  isCleanupCandidate,
  isRemovableClassification,
  parseFlyMachine,
  parseFlyMachines,
  readFlyMachineVmIdentity,
  redactEgressAllocation,
} from '../fly-right-sizing.mjs';
import {
  buildBillingSummary,
  estimateMonthlyCost,
  evaluateFreePlanEligibility,
  priceEgressAllocations,
  priceMachineMonth,
} from '../fly-cost-model.mjs';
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

describe('readFlyMachineVmIdentity', () => {
  it('reads the size from the provider-native guest block', () => {
    const identity = readFlyMachineVmIdentity({
      id: 'machine-guest',
      state: 'started',
      config: { guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 } },
    });

    assert.equal(identity.memoryMb, 2048);
    assert.equal(identity.cpus, 1);
    assert.equal(identity.cpuKind, 'shared');
  });

  it('reads the size from the older process-group shape', () => {
    const identity = readFlyMachineVmIdentity({
      id: 'machine-groups',
      state: 'started',
      config: {
        process_groups: [
          { name: 'console', type: 'console', memory_mb: 256 },
          { name: 'platform', type: 'app', memory_mb: 2048, cpus: 1, cpu_kind: 'shared' },
        ],
      },
    });

    assert.equal(identity.memoryMb, 2048);
    assert.equal(identity.cpus, 1);
    assert.equal(identity.cpuKind, 'shared');
    assert.equal(identity.processGroup, 'platform');
  });

  it('refuses a payload that names no Machine', () => {
    assert.equal(readFlyMachineVmIdentity({ state: 'started' }), null);
  });
});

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
  const ADDRESS_C = '203.0.113.12';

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

  it('audits the static egress allocation and leaves the plan-included addresses out of the audit', () => {
    const result = redactEgressAllocation({
      app: DECLARED_APP,
      allocations: [
        { type: 'shared_v4', address: ADDRESS_A },
        { type: 'v6', address: ADDRESS_B },
        { type: 'egress_v4', address: ADDRESS_C },
      ],
    });

    assert.deepEqual(result.fingerprints, [ipFingerprint(ADDRESS_C)]);
    assert.deepEqual(result.types, { shared_v4: 1, v6: 1, egress_v4: 1 });
    assert.equal(result.planIncludedCount, 2);
    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
    assert.ok(result.reason.includes('1 of 1 address(es)'));
  });

  it('retains an app that holds only plan-included addresses', () => {
    const result = redactEgressAllocation({
      app: DECLARED_APP,
      allocations: [{ type: 'shared_v4', address: ADDRESS_A }, { type: 'v6', address: ADDRESS_B }],
    });

    assert.equal(result.decision, EGRESS_DECISION.RETAIN);
    assert.deepEqual(result.fingerprints, []);
    assert.equal(result.planIncludedCount, 2);
  });

  it('keeps an allocation whose type the price table does not name in the audited set', () => {
    const result = redactEgressAllocation({
      app: DECLARED_APP,
      allocations: [{ type: 'mystery_v9', address: ADDRESS_A }],
    });

    assert.deepEqual(result.fingerprints, [ipFingerprint(ADDRESS_A)]);
    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
    assert.ok(result.reason.includes('mystery_v9'));
  });

  it('does not read an address it cannot fingerprint as plan-included', () => {
    const result = redactEgressAllocation({
      app: DECLARED_APP,
      allocations: [{ type: 'shared_v4', address: '' }],
    });

    assert.equal(result.decision, EGRESS_DECISION.UNRESOLVED);
    assert.deepEqual(result.fingerprints, []);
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

describe('provider-native payloads', () => {
  /**
   * The shape `fly machines list --json` and `GET /v1/apps/<app>/machines`
   * ACTUALLY emit.
   *
   * It carries no `app`, no `release_id` and no `config.process_groups`:
   * the app name lives in the request path, the memory in
   * `config.guest.memory_mb`, and the release and process group in
   * `config.metadata`. A parser that reads only the older shape reads
   * the whole organisation as null-valued, and an inventory built from
   * it looks empty while the organisation is fully running.
   *
   * Every value here is fake.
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
      instance_id: '01M96ZEAQDKDQ9D911YNAEC4F6',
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

  it('reads the memory, release and process group the provider actually emits', () => {
    const machine = parseFlyMachine(providerMachine());

    assert.equal(machine.processGroup, 'platform');
    assert.equal(machine.memoryMb, 2048);
    assert.equal(machine.release, 'rel_8ld7y4lmok992nwo');
    assert.equal(machine.state, 'started');
  });

  it('reads the app name the capture injected, and reports no app when none was injected', () => {
    assert.equal(parseFlyMachine(providerMachine({ app: DECLARED_APP })).app, DECLARED_APP);
    assert.equal(parseFlyMachine(providerMachine()).app, null);
  });

  it('keeps the image repository rather than the whole image object', () => {
    assert.equal(parseFlyMachine(providerMachine()).image, 'sindustries-platform-production');
  });

  it('never carries the private address or the environment into the record', () => {
    const serialised = JSON.stringify(parseFlyMachine(providerMachine()));

    assert.equal(serialised.includes('fd00:dead:beef'), false);
    assert.equal(serialised.includes('NODE_ENV'), false);
  });

  it('still reads the older process_groups shape', () => {
    const machine = parseFlyMachine(machinePayload());

    assert.equal(machine.processGroup, 'app');
    assert.equal(machine.memoryMb, 1024);
  });

  it('falls back to the process group in the environment when the metadata carries none', () => {
    const raw = providerMachine();
    raw.config = { ...raw.config, metadata: {} };

    assert.equal(parseFlyMachine(raw).processGroup, 'platform');
  });

  it('classifies a provider-native machine of a declared app', () => {
    const topology = {
      apps: {
        'sindustries-platform-production': {
          processGroups: [{ name: 'platform', memoryMb: 2048 }],
        },
      },
    };
    const machine = parseFlyMachine(
      providerMachine({ app: 'sindustries-platform-production' }),
    );

    assert.equal(classifyFlyMachine(machine, topology).classification, MACHINE_CLASSIFICATION.DECLARED_RUNTIME);
  });
});

describe('fly-cost-model: the published prices', () => {
  it('prices a published Machine shape from the table', () => {
    const price = priceMachineMonth({ cpuKind: 'shared', cpus: 1, memoryMb: 512 });

    assert.equal(price.status, 'priced');
    assert.equal(price.usd, 3.69);
  });

  it('prices a shape the table does not list from the CPU base plus the additional RAM rate', () => {
    const price = priceMachineMonth({ cpuKind: 'shared', cpus: 1, memoryMb: 2048 });

    assert.equal(price.status, 'priced');
    assert.equal(price.usd, 12.69);
  });

  it('refuses to price a Machine whose CPU kind is unknown', () => {
    const price = priceMachineMonth({ cpuKind: null, cpus: 1, memoryMb: 512 });

    assert.equal(price.status, 'unresolved');
    assert.equal(price.usd, undefined);
  });

  it('prices a static egress IP and leaves the free addresses free', () => {
    const priced = priceEgressAllocations([
      { type: 'egress_v4' },
      { type: 'egress_v6' },
      { type: 'v6' },
      { type: 'shared_v4' },
    ]);

    assert.equal(priced.status, 'priced');
    assert.equal(priced.usd, 7.2);
  });

  it('does not call an allocation type it does not know free', () => {
    const priced = priceEgressAllocations([{ type: 'mystery' }]);

    assert.equal(priced.status, 'unresolved');
  });

  it('does not call an allocation list it never read free', () => {
    const priced = priceEgressAllocations(undefined);

    assert.equal(priced.status, 'unresolved');
    assert.equal(priced.usd, null);
    assert.ok(priced.reason.includes('was not read'));
  });

  it('calls a list it read and found empty zero', () => {
    const priced = priceEgressAllocations([]);

    assert.equal(priced.status, 'priced');
    assert.equal(priced.usd, 0);
  });

  it('does not call the egress of an app it could not read free', () => {
    const priced = priceEgressAllocations([{ app: 'platform-production', unread: true }]);

    assert.equal(priced.status, 'unresolved');
    assert.equal(priced.usd, 0);
    assert.ok(priced.reason.includes('unread'));
  });

  it('keeps an unread egress section out of the floor instead of pricing it at zero', () => {
    const cost = estimateMonthlyCost({
      machines: [
        { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 256 },
      ],
    });

    assert.equal(cost.egress.status, 'unresolved');
    assert.equal(cost.floorUsd, 2.19);
    assert.ok(cost.floorMeans.includes('egress charges could not be read'));
  });

  it('estimates a floor and names every section it could not read', () => {
    const cost = estimateMonthlyCost({
      machines: [
        { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 256 },
      ],
      allocations: [{ type: 'egress_v4' }],
    });

    assert.equal(cost.floorUsd, 5.79);
    assert.equal(cost.compute.status, 'priced');
    assert.equal(cost.stoppedMachines.status, 'unresolved');
    assert.equal(cost.extensions.status, 'unresolved');
    assert.equal(cost.dataTransfer.status, 'unresolved');
  });

  it('makes a static egress IP an account blocker even when the compute fits the credit', () => {
    const machines = [
      { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 256 },
    ];
    const cost = estimateMonthlyCost({ machines, allocations: [{ type: 'egress_v4' }] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines });

    assert.equal(eligibility.compute.status, 'eligible');
    assert.equal(eligibility.account.status, 'ineligible');
  });

  it('will not show an account to be free while its extensions are unread', () => {
    const machines = [
      { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 256 },
    ];
    const cost = estimateMonthlyCost({ machines, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines });

    assert.equal(eligibility.compute.status, 'eligible');
    assert.equal(eligibility.account.status, 'unresolved');
  });

  it('calls a running topology that costs more than the credit ineligible', () => {
    const machines = [
      { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 2048 },
    ];
    const cost = estimateMonthlyCost({ machines, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines });

    assert.equal(eligibility.compute.status, 'ineligible');
    assert.equal(eligibility.compute.monthlyComputeUsd, 12.69);
    assert.ok(eligibility.compute.reasons.join(' ').includes('$5/month'));
  });
});

describe('buildBillingSummary', () => {
  const MACHINES = [
    { id: 'm1', app: 'a', state: 'started', cpuKind: 'shared', cpus: 1, memoryMb: 256 },
  ];

  it('does not invent a billing period the API does not expose', () => {
    const cost = estimateMonthlyCost({ machines: MACHINES, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines: MACHINES });
    const billing = buildBillingSummary({ cost, eligibility });

    assert.equal(billing.period, null);
    assert.ok(billing.periodReason.includes('invoice'));
  });

  it('states that the monthly amount is a floor and not the bill', () => {
    const cost = estimateMonthlyCost({ machines: MACHINES, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines: MACHINES });
    const billing = buildBillingSummary({ cost, eligibility });

    assert.equal(billing.beforeMonthly, 2.19);
    assert.equal(billing.beforeMonthlyKind, 'floor');
    assert.ok(billing.beforeMonthlyMeans.includes('could be read'));
    assert.equal(billing.afterMonthly, null);
    assert.ok(billing.afterMonthlyReason.includes('no change'));
  });

  it('does not answer the free-tier question for an account it could not read', () => {
    const cost = estimateMonthlyCost({ machines: MACHINES, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines: MACHINES });
    const billing = buildBillingSummary({ cost, eligibility });

    assert.equal(eligibility.compute.status, 'eligible');
    assert.equal(billing.freeTierStatus, 'unresolved');
    assert.equal(billing.freeTierEligible, null);
    assert.ok(billing.freeTierReasons.length > 0);
  });

  it('answers the free-tier question for an account the price table decided', () => {
    const cost = estimateMonthlyCost({ machines: MACHINES, allocations: [{ type: 'egress_v4' }] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines: MACHINES });
    const billing = buildBillingSummary({ cost, eligibility });

    assert.equal(billing.freeTierStatus, 'ineligible');
    assert.equal(billing.freeTierEligible, false);
    assert.ok(billing.blockers.join(' ').includes('static egress'));
  });

  it('carries the extensions line with no price rather than a price of zero', () => {
    const cost = estimateMonthlyCost({ machines: MACHINES, allocations: [] });
    const eligibility = evaluateFreePlanEligibility({ cost, machines: MACHINES });
    const billing = buildBillingSummary({ cost, eligibility });

    assert.equal(billing.lines.compute.usd, 2.19);
    assert.equal(billing.lines.extensions.status, 'unresolved');
    assert.equal(billing.lines.extensions.usd, null);
    assert.ok(billing.blockers.join(' ').includes('extensions'));
  });

  it('produces no amount and no verdict when there is no cost record at all', () => {
    const billing = buildBillingSummary({});

    assert.equal(billing.beforeMonthly, null);
    assert.equal(billing.beforeMonthlyKind, 'unavailable');
    assert.equal(billing.freeTierStatus, 'unresolved');
    assert.equal(billing.freeTierEligible, null);
    assert.ok(billing.freeTierReasons.length > 0);
  });

  it('refuses an evidence document that answers the free-tier question for an unread account', () => {
    assert.throws(
      () =>
        assertRightSizingEvidence({
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          capturedAt: '2026-12-07T08:00:00Z',
          organisation: 'sindustries-test',
          apps: [],
          billing: { freeTierStatus: 'unresolved', freeTierEligible: false },
        }),
      /free-tier question/,
    );
  });
});

describe('evaluateRollback', () => {
  const evidence = {
    schemaVersion: 1,
    capturedAt: '2026-12-07T08:00:00Z',
    organisation: 'sindustries-test',
    apps: [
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
            evidence: ['the app is not declared by the repository and the machine is stopped'],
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
    ],
    change: null,
    billing: null,
  };

  const machineRollback = {
    restore: 'fly machine run --app sindustries-retired-staging --region syd --memory-mb 512',
    app: 'sindustries-retired-staging',
    machineId: 'machine-stale',
    region: 'syd',
    memoryMb: 512,
  };

  it('refuses a change with no rollback at all', () => {
    const result = evaluateRollback({ rollback: null, kind: 'machine', targetId: 'machine-stale', evidence });
    assert.equal(result.ok, false);
    assert.equal(result.blockers[0].code, 'missing-rollback');
  });

  it('accepts a recreate path that names the app, the region and the size', () => {
    const result = evaluateRollback({
      rollback: machineRollback,
      kind: 'machine',
      targetId: 'machine-stale',
      evidence,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.blockers, []);
  });

  it('refuses a rollback that names no restore step', () => {
    const result = evaluateRollback({
      rollback: { ...machineRollback, restore: '' },
      kind: 'machine',
      targetId: 'machine-stale',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-incomplete'));
  });

  it('refuses a recreate path with no size, because a different size is a different Machine', () => {
    const result = evaluateRollback({
      rollback: { ...machineRollback, memoryMb: undefined },
      kind: 'machine',
      targetId: 'machine-stale',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-incomplete'));
  });

  it('refuses a rollback that restores another Machine', () => {
    const result = evaluateRollback({
      rollback: { ...machineRollback, machineId: 'machine-other' },
      kind: 'machine',
      targetId: 'machine-stale',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-mismatch'));
  });

  it('refuses a rollback that recreates the Machine at another size', () => {
    const result = evaluateRollback({
      rollback: { ...machineRollback, memoryMb: 1024 },
      kind: 'machine',
      targetId: 'machine-stale',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-mismatch'));
  });

  it('accepts a reallocation that records the allowlist change', () => {
    const result = evaluateRollback({
      rollback: {
        restore: 'fly ips allocate --app sindustries-retired-staging --region syd',
        app: 'sindustries-retired-staging',
        fingerprints: ['fingerprint-a'],
        allowlistChange: 'the postgres-primary allowlist is updated with the reallocated address',
      },
      kind: 'egress',
      targetId: 'sindustries-retired-staging',
      evidence,
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
  });

  it('refuses a reallocation that records no allowlist change', () => {
    const result = evaluateRollback({
      rollback: {
        restore: 'fly ips allocate --app sindustries-retired-staging --region syd',
        app: 'sindustries-retired-staging',
        fingerprints: ['fingerprint-a'],
      },
      kind: 'egress',
      targetId: 'sindustries-retired-staging',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-incomplete'));
  });

  it('refuses a reallocation of another app', () => {
    const result = evaluateRollback({
      rollback: {
        restore: 'fly ips allocate --app sindustries-other --region syd',
        app: 'sindustries-other',
        fingerprints: ['fingerprint-a'],
        allowlistChange: 'the postgres-primary allowlist is updated with the reallocated address',
      },
      kind: 'egress',
      targetId: 'sindustries-retired-staging',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-mismatch'));
  });

  it('refuses a reallocation of an allocation the app does not have', () => {
    const result = evaluateRollback({
      rollback: {
        restore: 'fly ips allocate --app sindustries-retired-staging --region syd',
        app: 'sindustries-retired-staging',
        fingerprints: ['fingerprint-z'],
        allowlistChange: 'the postgres-primary allowlist is updated with the reallocated address',
      },
      kind: 'egress',
      targetId: 'sindustries-retired-staging',
      evidence,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((entry) => entry.code === 'rollback-mismatch'));
  });
});
