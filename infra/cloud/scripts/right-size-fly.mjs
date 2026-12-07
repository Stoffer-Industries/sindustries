#!/usr/bin/env node
/**
 * right-size-fly.mjs — the guarded operator CLI for the Fly right-sizing
 * task (2de2673e, "Right-size Fly infrastructure", Slice 2).
 *
 * WHY THIS EXISTS
 *
 * Slice 1 (infra/cloud/platform/fly-right-sizing.mjs) is the PARSING AND
 * REDACTION layer: it turns a provider payload into the versioned evidence
 * shape and never mutates anything. This file is the layer above it: it
 * decides whether ONE exact object may be changed, on evidence, and it
 * refuses everything it cannot prove.
 *
 * The whole task rests on one promise: production stays available, and
 * nothing is deleted, resized or deallocated without a pre-change
 * read-back, a rollback and a post-change verification. A CLI that
 * "just runs flyctl" cannot keep that promise, so every command here is a
 * GATE, and the gates fail closed.
 *
 * THE FOUR RULES THIS FILE ENCODES
 *
 *   1. ONE EXACT OBJECT. There is no bulk mode. A plan names exactly one
 *      Machine or one egress allocation, and a target that names more
 *      than one is refused outright rather than trimmed to one.
 *   2. EVIDENCE BEFORE ACTION. A mutation may only be planned against an
 *      evidence document that is (a) a schema this file understands,
 *      (b) recent enough to describe the organisation as it is now, and
 *      (c) about an object the evidence actually contains. Stale evidence
 *      is refused, not warned about.
 *   3. UNREADABLE IS NEVER EMPTY. An unreadable health read, an
 *      unreadable topology, an unreadable event list — each becomes
 *      "unresolved" and blocks the change. A read that failed is not a
 *      read that found nothing.
 *   4. CONFIRMATION BINDS TO THE SNAPSHOT. The confirmation nonce is
 *      derived from the evidence snapshot AND the exact target, so a
 *      nonce for one Machine cannot authorise another, and a nonce for
 *      an old snapshot cannot authorise a change against a new one.
 *
 * WHAT THIS FILE DOES NOT DO
 *
 * It never resizes anything (the sizing trials are a separate slice, and
 * they change a committed overlay rather than a live Machine), and it
 * never approves its own work. It also never mutates a provider by
 * default: `delete-machine` and `deallocate-egress` produce an AUTHORISED
 * PLAN, and the plan is what an operator (or a later slice with a
 * verified provider client) executes. A CLI that deletes a production
 * Machine because a flag was present would be the exact failure this
 * task exists to prevent.
 *
 * Pure Node, no deps.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  EGRESS_DECISION,
  MACHINE_CLASSIFICATION,
  STOPPED_MACHINE_STATE,
  assertRightSizingEvidence,
  buildRightSizingEvidence,
  classifyFlyMachine,
  isActiveMachineState,
  parseFlyMachines,
  redactEgressAllocation,
} from '../platform/fly-right-sizing.mjs';

/**
 * How old an evidence document may be and still describe the
 * organisation as it is now.
 *
 * Thirty minutes is the window the tech design's "pre-change read-back"
 * implies: long enough for an operator to read the evidence and get an
 * approval, short enough that a Machine created after the read is not
 * silently invisible to the change.
 */
export const DEFAULT_MAX_EVIDENCE_AGE_MS = 30 * 60 * 1000;

/**
 * The target kinds this CLI can act on.
 */
export const TARGET_KIND = Object.freeze({
  MACHINE: 'machine',
  EGRESS: 'egress',
});

/**
 * A blocker is a refusal, and a refusal always names the code that
 * produced it so the operator can tell WHICH rule stopped the change.
 *
 * @param {string} code
 * @param {string} message
 * @returns {{ code: string, message: string }}
 */
function blocker(code, message) {
  return { code, message };
}

/**
 * Parse an ISO-8601 timestamp.
 *
 * @param {unknown} value
 * @returns {number|null} epoch milliseconds, or null when unreadable
 */
function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Read one JSON file.
 *
 * @param {string} path
 * @returns {unknown}
 */
export function readJsonFile(path) {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error.message}`);
  }
}

/**
 * Write one JSON file, creating its directory when needed.
 *
 * @param {string} path
 * @param {unknown} value
 */
export function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * The confirmation nonce for one target against one evidence snapshot.
 *
 * The nonce is derived, not stored: the operator reads it from the
 * preflight output, and the CLI recomputes it from the same evidence and
 * the same target. It therefore cannot be replayed against a different
 * Machine, a different allocation, or a newer capture.
 *
 * @param {object} input
 * @param {object} input.evidence the evidence document
 * @param {{ kind: string, id: string }} input.target the exact target
 * @returns {string} a short hex nonce
 */
export function computeConfirmationNonce({ evidence, target }) {
  const material = [
    String(evidence?.schemaVersion ?? ''),
    String(evidence?.capturedAt ?? ''),
    String(target?.kind ?? ''),
    String(target?.id ?? ''),
  ].join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/**
 * Find one Machine in an evidence document.
 *
 * @param {object} evidence
 * @param {string} machineId
 * @returns {{ app: object|null, machine: object|null }}
 */
export function findMachineInEvidence(evidence, machineId) {
  const wanted = String(machineId ?? '').trim();
  for (const app of Array.isArray(evidence?.apps) ? evidence.apps : []) {
    for (const machine of Array.isArray(app?.machines) ? app.machines : []) {
      if (String(machine?.id ?? '') === wanted) return { app, machine };
    }
  }
  return { app: null, machine: null };
}

/**
 * Find one app in an evidence document.
 *
 * @param {object} evidence
 * @param {string} appName
 * @returns {object|null}
 */
export function findAppInEvidence(evidence, appName) {
  const wanted = String(appName ?? '').trim();
  for (const app of Array.isArray(evidence?.apps) ? evidence.apps : []) {
    if (String(app?.name ?? '') === wanted) return app;
  }
  return null;
}

/**
 * Run the preflight gates for one target.
 *
 * The gates are the tech design's list, one blocker each:
 * stale evidence, a concurrent release, an unknown Machine, an unhealthy
 * route, config drift and a missing rollback.
 *
 * @param {object} input
 * @param {object} input.evidence the evidence document
 * @param {{ kind: string, id: string }} input.target the exact target
 * @param {number|string|Date} [input.now] the time the check runs at
 * @param {number} [input.maxAgeMs] how old the evidence may be
 * @param {object|null} [input.rollback] the recorded rollback
 * @param {object|null} [input.health] the health read: { routes: [{ path, ok }] }
 * @param {string|null} [input.currentReleaseId] the release the provider
 *   reports now, when the operator read it separately
 * @param {number|null} [input.currentDeclaredMemoryMb] the declared
 *   memory the manifests render now
 * @returns {{ ok: boolean, blockers: Array<object>, nonce: string }}
 */
export function evaluatePreflight({
  evidence,
  target,
  now = new Date(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS,
  rollback = null,
  health = null,
  currentReleaseId = null,
  currentDeclaredMemoryMb = null,
}) {
  const blockers = [];
  const kind = String(target?.kind ?? '');
  const id = String(target?.id ?? '');

  try {
    assertRightSizingEvidence(evidence);
  } catch (error) {
    blockers.push(blocker('evidence-invalid', error.message));
    return { ok: false, blockers, nonce: '' };
  }

  // The evidence must describe the organisation as it is NOW.
  const capturedAt = parseTimestamp(evidence?.capturedAt);
  const nowMs = now instanceof Date ? now.getTime() : parseTimestamp(now);
  if (capturedAt === null) {
    blockers.push(blocker('evidence-unreadable', 'the evidence carries no readable capture time'));
  } else if (nowMs === null) {
    blockers.push(blocker('evidence-unreadable', 'the check time is not readable'));
  } else if (nowMs - capturedAt > maxAgeMs) {
    blockers.push(
      blocker(
        'evidence-stale',
        `the evidence was captured ${Math.round((nowMs - capturedAt) / 60000)} minute(s) ago, and the limit is ${Math.round(maxAgeMs / 60000)} minute(s)`,
      ),
    );
  }

  // The target must be one the evidence actually contains. A target the
  // evidence does not mention is a target nobody assessed.
  let machine = null;
  let app = null;
  if (kind === TARGET_KIND.MACHINE) {
    const found = findMachineInEvidence(evidence, id);
    machine = found.machine;
    app = found.app;
    if (!machine) {
      blockers.push(blocker('target-unknown', `the evidence contains no machine with id ${id}`));
    }
  } else if (kind === TARGET_KIND.EGRESS) {
    app = findAppInEvidence(evidence, id);
    if (!app) {
      blockers.push(blocker('target-unknown', `the evidence contains no app named ${id}`));
    }
  } else {
    blockers.push(blocker('target-unknown', `unknown target kind "${kind}"`));
  }

  if (machine) {
    const classification = String(machine.classification ?? '');
    const state = String(machine.state ?? '').toLowerCase();

    if (classification === MACHINE_CLASSIFICATION.UNKNOWN) {
      blockers.push(
        blocker('target-not-classified', `machine ${id} is classified unknown, so it is not provably removable`),
      );
    }
    if (classification === MACHINE_CLASSIFICATION.DECLARED_RUNTIME) {
      blockers.push(
        blocker('target-declared-runtime', `machine ${id} IS the declared runtime of its app`),
      );
    }
    if (isActiveMachineState(state)) {
      blockers.push(blocker('target-active', `machine ${id} is ${state}, so it is still serving`));
    } else if (state !== STOPPED_MACHINE_STATE) {
      blockers.push(
        blocker('target-not-stopped', `machine ${id} is in state "${state || '(unreadable)'}", which is neither active nor stopped`),
      );
    }
    if (currentReleaseId && machine.release && String(currentReleaseId) !== String(machine.release)) {
      blockers.push(
        blocker(
          'concurrent-release',
          `the provider now reports release ${currentReleaseId} for machine ${id}, but the evidence was taken at release ${machine.release}`,
        ),
      );
    }
    if (
      currentDeclaredMemoryMb !== null &&
      Number.isFinite(Number(currentDeclaredMemoryMb)) &&
      machine.memoryMb !== null &&
      Number(currentDeclaredMemoryMb) !== Number(machine.memoryMb)
    ) {
      blockers.push(
        blocker(
          'config-drift',
          `the manifests now declare ${currentDeclaredMemoryMb} MB for machine ${id}, but the evidence recorded ${machine.memoryMb} MB`,
        ),
      );
    }
  }

  if (app && kind === TARGET_KIND.EGRESS) {
    const egress = app.egress ?? {};
    const decision = String(egress.decision ?? EGRESS_DECISION.UNRESOLVED);
    if (decision === EGRESS_DECISION.RETAIN) {
      blockers.push(
        blocker('egress-allowlisted', `the egress allocation of app ${id} is allowlisted, so it is retained`),
      );
    } else if (decision !== EGRESS_DECISION.DEALLOCATE) {
      blockers.push(
        blocker(
          'egress-unresolved',
          `the egress allocation of app ${id} is ${decision}, so its owner has not confirmed it is unused`,
        ),
      );
    }
    if (!Array.isArray(egress.owners) || egress.owners.length === 0) {
      blockers.push(
        blocker('egress-unowned', `the egress allocation of app ${id} has no declared dependency owner`),
      );
    }
  }

  // A health read that failed is not a health read that found nothing.
  if (health === null || health === undefined) {
    blockers.push(blocker('health-unreadable', 'no health read was supplied for the change'));
  } else {
    const routes = Array.isArray(health.routes) ? health.routes : [];
    if (routes.length === 0) {
      blockers.push(blocker('health-unreadable', 'the health read contains no route, so it proves nothing'));
    }
    for (const route of routes) {
      if (route?.ok !== true) {
        blockers.push(
          blocker(
            'unhealthy-route',
            `route ${String(route?.path ?? '(unnamed)')} is not healthy`,
          ),
        );
      }
    }
  }

  // A change with no rollback is a change that cannot be undone.
  if (!rollback || typeof rollback !== 'object' || !String(rollback.restore ?? '').trim()) {
    blockers.push(blocker('missing-rollback', 'no rollback was recorded for this change'));
  }

  return {
    ok: blockers.length === 0,
    blockers,
    nonce: blockers.length === 0 ? computeConfirmationNonce({ evidence, target }) : '',
  };
}

/**
 * Plan the removal of exactly one Machine.
 *
 * @param {object} input
 * @param {object} input.evidence the evidence document
 * @param {string|string[]} input.machineId the exact machine id (one)
 * @param {{ ok: boolean, blockers: Array<object> }} input.preflight
 * @param {string} input.nonce the operator's confirmation nonce
 * @returns {{ ok: boolean, blockers: Array<object>, plan: object|null }}
 */
export function planMachineDeletion({ evidence, machineId, preflight, nonce }) {
  const blockers = [];

  // ONE EXACT OBJECT: more than one id is refused, not trimmed.
  const ids = Array.isArray(machineId) ? machineId.map((value) => String(value).trim()) : [String(machineId ?? '').trim()];
  if (ids.length !== 1 || ids[0] === '') {
    blockers.push(
      blocker(
        'bulk-target-refused',
        `this command changes exactly one machine; ${ids.length === 0 ? 'no target was named' : `${ids.length} targets were named`}`,
      ),
    );
  }
  if (ids.some((id) => id.includes(',') || id.includes('*') || id.includes(' '))) {
    blockers.push(blocker('bulk-target-refused', 'the target names more than one machine'));
  }

  if (!preflight || preflight.ok !== true) {
    blockers.push(
      blocker('preflight-refused', 'the preflight did not pass, so the change is not authorised'),
    );
  }

  const id = ids[0] ?? '';
  const expected = computeConfirmationNonce({
    evidence,
    target: { kind: TARGET_KIND.MACHINE, id },
  });
  if (String(nonce ?? '') !== expected) {
    blockers.push(
      blocker(
        'nonce-mismatch',
        `the confirmation nonce does not match this target and this evidence snapshot (expected ${expected})`,
      ),
    );
  }

  const { app, machine } = findMachineInEvidence(evidence, id);
  if (!machine) {
    blockers.push(blocker('target-unknown', `the evidence contains no machine with id ${id}`));
  }

  if (blockers.length > 0) return { ok: false, blockers, plan: null };

  return {
    ok: true,
    blockers: [],
    plan: {
      action: 'delete-machine',
      target: { kind: TARGET_KIND.MACHINE, id, app: app?.name ?? machine.app ?? null },
      machine: {
        id: machine.id,
        state: machine.state,
        classification: machine.classification,
        release: machine.release ?? null,
        memoryMb: machine.memoryMb ?? null,
      },
      preRead: {
        capturedAt: evidence.capturedAt,
        organisation: evidence.organisation ?? null,
        evidenceMachine: machine,
      },
      confirmationNonce: expected,
    },
  };
}

/**
 * Plan the deallocation of exactly one egress allocation.
 *
 * @param {object} input
 * @param {object} input.evidence the evidence document
 * @param {string} input.appName the exact app whose allocation is targeted
 * @param {{ ok: boolean, blockers: Array<object> }} input.preflight
 * @param {string} input.nonce the operator's confirmation nonce
 * @returns {{ ok: boolean, blockers: Array<object>, plan: object|null }}
 */
export function planEgressDeallocation({ evidence, appName, preflight, nonce }) {
  const blockers = [];

  const id = String(appName ?? '').trim();
  if (!id) {
    blockers.push(blocker('target-unknown', 'no egress allocation was named'));
  }

  if (!preflight || preflight.ok !== true) {
    blockers.push(
      blocker('preflight-refused', 'the preflight did not pass, so the change is not authorised'),
    );
  }

  const expected = computeConfirmationNonce({
    evidence,
    target: { kind: TARGET_KIND.EGRESS, id },
  });
  if (String(nonce ?? '') !== expected) {
    blockers.push(
      blocker(
        'nonce-mismatch',
        `the confirmation nonce does not match this target and this evidence snapshot (expected ${expected})`,
      ),
    );
  }

  const app = findAppInEvidence(evidence, id);
  if (!app) {
    blockers.push(blocker('target-unknown', `the evidence contains no app named ${id}`));
  }

  if (blockers.length > 0) return { ok: false, blockers, plan: null };

  return {
    ok: true,
    blockers: [],
    plan: {
      action: 'deallocate-egress',
      target: { kind: TARGET_KIND.EGRESS, id },
      egress: app.egress ?? null,
      preRead: {
        capturedAt: evidence.capturedAt,
        organisation: evidence.organisation ?? null,
      },
      confirmationNonce: expected,
    },
  };
}

/**
 * Build the evidence document from a provider capture.
 *
 * The capture is the raw provider payload; the topology is the declared
 * shape the repository renders. The classification and the redaction are
 * Slice 1's job — this command only assembles them into the versioned
 * document the gates read.
 *
 * @param {object} input
 * @param {object} input.capture { organisation, capturedAt, apps: [...] }
 * @param {object} input.topology { apps: { name: { processGroups: [...] } } }
 * @returns {object} the evidence document
 */
export function buildInventory({ capture, topology }) {
  const apps = [];
  for (const entry of Array.isArray(capture?.apps) ? capture.apps : []) {
    const name = String(entry?.name ?? '');
    const machines = parseFlyMachines(entry?.machines).map((machine) => {
      const classified = classifyFlyMachine(machine, topology);
      return { ...machine, ...classified };
    });
    const egress = redactEgressAllocation(
      { app: name, addresses: entry?.egress?.addresses ?? [] },
      {
        allowlistedFingerprints: capture?.allowlistedFingerprints ?? [],
        ownersByFingerprint: capture?.ownersByFingerprint ?? {},
        confirmedUnusedFingerprints: capture?.confirmedUnusedFingerprints ?? [],
      },
    );
    apps.push({
      name,
      declared: Boolean(topology?.apps && Object.hasOwn(topology.apps, name)),
      machines,
      egress: {
        fingerprints: egress.fingerprints,
        owners: egress.owners,
        allowlistedFingerprints: egress.allowlistedFingerprints ?? [],
        decision: egress.decision,
        reason: egress.reason,
      },
    });
  }
  return buildRightSizingEvidence({
    capturedAt: capture?.capturedAt ?? '',
    organisation: capture?.organisation ?? '',
    apps,
  });
}

/**
 * Append a post-change read to the evidence.
 *
 * The verification is the other half of the promise: the evidence records
 * what the change looked like BEFORE and what it looks like AFTER. A
 * section the operator could not read is recorded as unresolved, because
 * an unread section is not an empty one.
 *
 * @param {object} input
 * @param {object} input.evidence the evidence document
 * @param {object} input.postRead { capturedAt, health, topology, events, memory }
 * @returns {object} the evidence with `change.postRead` set
 */
export function buildVerificationRecord({ evidence, postRead }) {
  const read = postRead ?? {};
  const section = (value) => {
    if (value === null || value === undefined) {
      return { status: 'unresolved', reason: 'the section could not be read' };
    }
    if (Array.isArray(value) && value.length === 0) {
      return { status: 'unresolved', reason: 'the section was read but is empty, which proves nothing' };
    }
    return { status: 'read', value };
  };

  const change = evidence?.change && typeof evidence.change === 'object' ? evidence.change : {};
  const updated = {
    ...evidence,
    change: {
      ...change,
      verifiedAt: String(read.capturedAt ?? ''),
      postRead: {
        health: section(read.health),
        topology: section(read.topology),
        events: section(read.events),
        memory: section(read.memory),
      },
    },
  };

  try {
    assertRightSizingEvidence(updated);
  } catch (error) {
    throw new Error(`the post-change read produced invalid evidence: ${error.message}`);
  }
  return updated;
}

/**
 * Parse `--flag value` style arguments.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      args[flag.slice(2)] = true;
      continue;
    }
    args[flag.slice(2)] = value;
    index += 1;
  }
  return args;
}

/**
 * CLI entry point.
 *
 * @param {string[]} [argv]
 * @returns {number} exit code
 */
export function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  let args;
  try {
    args = parseArgs(rest);
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 2;
  }

  try {
    if (command === 'inventory') {
      const capture = readJsonFile(String(args.capture ?? ''));
      const topology = readJsonFile(String(args.topology ?? ''));
      const evidence = buildInventory({ capture, topology });
      if (args.out) {
        writeJsonFile(String(args.out), evidence);
        console.error(`wrote ${args.out}`);
      } else {
        process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
      }
      return 0;
    }

    if (command === 'preflight') {
      const evidence = readJsonFile(String(args.evidence ?? ''));
      const kind = args['egress-app'] ? TARGET_KIND.EGRESS : TARGET_KIND.MACHINE;
      const target = {
        kind,
        id: String(kind === TARGET_KIND.EGRESS ? args['egress-app'] : args.target ?? ''),
      };
      const rollback = args.rollback ? readJsonFile(String(args.rollback)) : null;
      const health = args.health ? readJsonFile(String(args.health)) : null;
      const result = evaluatePreflight({
        evidence,
        target,
        now: args.now ? new Date(String(args.now)) : new Date(),
        rollback,
        health,
        currentReleaseId: args['current-release'] ? String(args['current-release']) : null,
        currentDeclaredMemoryMb: args['declared-memory-mb']
          ? Number(args['declared-memory-mb'])
          : null,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }

    if (command === 'delete-machine' || command === 'deallocate-egress') {
      const evidence = readJsonFile(String(args.evidence ?? ''));
      const rollback = args.rollback ? readJsonFile(String(args.rollback)) : null;
      const health = args.health ? readJsonFile(String(args.health)) : null;
      const kind =
        command === 'delete-machine' ? TARGET_KIND.MACHINE : TARGET_KIND.EGRESS;
      const target = {
        kind,
        id: String(kind === TARGET_KIND.MACHINE ? args.machine ?? '' : args.app ?? ''),
      };
      const preflight = evaluatePreflight({
        evidence,
        target,
        now: args.now ? new Date(String(args.now)) : new Date(),
        rollback,
        health,
      });
      const plan =
        kind === TARGET_KIND.MACHINE
          ? planMachineDeletion({
              evidence,
              machineId: String(args.machine ?? ''),
              preflight,
              nonce: String(args.confirm ?? ''),
            })
          : planEgressDeallocation({
              evidence,
              appName: String(args.app ?? ''),
              preflight,
              nonce: String(args.confirm ?? ''),
            });

      if (!plan.ok) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return 1;
      }
      if (args.out) {
        writeJsonFile(String(args.out), plan.plan);
        console.error(`wrote ${args.out}`);
      } else {
        process.stdout.write(`${JSON.stringify(plan.plan, null, 2)}\n`);
      }
      return 0;
    }

    if (command === 'verify') {
      const evidence = readJsonFile(String(args.evidence ?? ''));
      const postRead = readJsonFile(String(args['post-read'] ?? ''));
      const updated = buildVerificationRecord({ evidence, postRead });
      if (args.out) {
        writeJsonFile(String(args.out), updated);
        console.error(`wrote ${args.out}`);
      } else {
        process.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
      }
      return 0;
    }

    console.error(
      '::error::usage: right-size-fly.mjs <inventory|preflight|delete-machine|deallocate-egress|verify> [flags]',
    );
    return 2;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main());
}
