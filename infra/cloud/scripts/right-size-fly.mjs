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
 * THE CAPTURE
 *
 * `capture` reads the WHOLE organisation, read-only, and writes the
 * capture that `inventory` consumes. It exists because the provider does
 * not emit the shape the parser used to expect: the app name lives only
 * in the request path, the memory lives in `config.guest.memory_mb`, and
 * the release and process group live in `config.metadata`. A capture
 * written by hand proves nothing, and a capture taken from a payload the
 * parser cannot read describes an organisation that looks empty while it
 * is fully running.
 *
 * The capture carries the raw egress addresses the redaction layer needs
 * to fingerprint, so it is written with owner-only permissions and the
 * CLI refuses to write it inside a git working tree.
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
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  EGRESS_DECISION,
  MACHINE_CLASSIFICATION,
  STOPPED_MACHINE_STATE,
  assertRightSizingEvidence,
  buildRightSizingEvidence,
  classifyFlyMachine,
  evaluateRollback,
  isActiveMachineState,
  parseFlyMachines,
  readFlyMachineVmIdentity,
  redactEgressAllocation,
} from '../platform/fly-right-sizing.mjs';
import { buildEnvironmentFacts } from '../platform/platform-environment-facts.mjs';
import { buildDeclaredTopology } from '../platform/fly-topology.mjs';
import {
  buildBillingSummary,
  estimateMonthlyCost,
  evaluateFreePlanEligibility,
  isStartedMachineState,
} from '../platform/fly-cost-model.mjs';
import { formatMemoryMb, parseMemoryMb, renderFlyConfig } from '../platform/render-fly-config.mjs';

/**
 * The repository root, derived from this file's own location.
 *
 * The candidate-config command renders the COMMITTED production configs,
 * so it must resolve the same paths the deploy workflow resolves. The
 * facts module resolves them against its own root, which is the same
 * repository.
 *
 * @returns {string}
 */
export function repoRootDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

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
 * The topology input that means "derive it from the committed repository
 * configuration".
 *
 * The hand-written topology file was a second copy of the repository's
 * own facts, and it decided what could be DELETED. The derived topology
 * is produced from the committed configs by the same renderer that
 * produces what Fly deploys, so it cannot drift from them.
 */
export const DERIVED_TOPOLOGY = 'derived';

/**
 * Resolve the `--topology` input.
 *
 * Two inputs are accepted: the literal `derived`, which derives the
 * declared topology from the committed configuration, and a path to a
 * topology document. A path is still accepted because a reconciliation
 * may need to be reproduced against the topology that was in force when
 * the capture was taken — but the derived topology is what an operator
 * should use now.
 *
 * @param {string} value the `--topology` value
 * @param {{repoRoot?: string}} options
 * @returns {{topology: object, source: object}}
 */
export function resolveTopologyInput(value, { repoRoot = repoRootDir() } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    throw new Error(
      'a topology input is required — pass `--topology derived` to derive the declared ' +
        'topology from the committed repository configuration, or `--topology <file>`',
    );
  }
  if (raw === DERIVED_TOPOLOGY) {
    const topology = buildDeclaredTopology({ repoRoot });
    return {
      topology,
      source: {
        kind: DERIVED_TOPOLOGY,
        derivedFrom: [
          ...new Set(topology.sources.map((entry) => entry.config ?? entry.shared)),
        ],
      },
    };
  }
  return { topology: readJsonFile(raw), source: { kind: 'file', path: raw } };
}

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
 * @param {number} [mode] the file mode, for artifacts that carry raw
 *   addresses and must not be world-readable
 */
export function writeJsonFile(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    ...(mode === undefined ? {} : { mode }),
  });
}

/**
 * The nearest directory at or above `path` that is a git working tree.
 *
 * A capture carries the raw egress addresses that the redaction layer
 * turns into fingerprints, so it must never land inside a repository: a
 * committed raw address is a disclosure, and a staged one is a disclosure
 * waiting for the next `git add -A`.
 *
 * @param {string} path
 * @returns {string|null}
 */
export function findGitRoot(path) {
  let current = resolve(dirname(path));
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Project one provider Machine into the capture shape.
 *
 * The projection is MINIMAL ON PURPOSE. The provider payload carries
 * things a capture file must not keep:
 *
 *   - `private_ip` — a raw address of the Machine;
 *   - `image_ref.digest` and `image_ref.labels` — the digest and the
 *     CI labels of the build;
 *   - `config.env` — the Machine's environment, which may hold secrets
 *     in any app, and which the parser never needs because the process
 *     group also lives in the Machine metadata.
 *
 * What it keeps is exactly what the parser and the classifier need, at
 * the PROVIDER-NATIVE field paths, so the shape the parser reads is the
 * shape the provider emits rather than a shape somebody transcribed by
 * hand.
 *
 * @param {unknown} raw a Machine object from the provider
 * @param {string} appName the app the Machine was read for; the provider
 *   does not carry it in the payload, so the capture injects it
 * @returns {object} the projected Machine
 */
export function projectFlyMachine(raw, appName) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const config = source.config && typeof source.config === 'object' ? source.config : {};
  const metadata = config.metadata && typeof config.metadata === 'object' ? config.metadata : {};

  // ONE reader of the Machine's size. The provider-native guest block
  // and the older process-group shape both carry it, and a projection
  // that keeps only one of them reads every Machine of the other shape
  // as having no size: a capture that cannot say how big it is, which is
  // the empty-reading failure this tool exists to prevent.
  const identity = readFlyMachineVmIdentity(source);

  const projected = {
    id: String(source.id ?? source.machine_id ?? '').trim(),
    app: String(appName ?? '').trim(),
    state: String(source.state ?? '').trim().toLowerCase(),
    region: source.region ? String(source.region) : null,
    instance_id: source.instance_id ? String(source.instance_id) : null,
    created_at: source.created_at ? String(source.created_at) : null,
    updated_at: source.updated_at ? String(source.updated_at) : null,
  };

  const guest = {};
  if (identity?.cpuKind) guest.cpu_kind = identity.cpuKind;
  if (identity?.cpus !== null && identity?.cpus !== undefined) guest.cpus = identity.cpus;
  if (identity?.memoryMb !== null && identity?.memoryMb !== undefined) {
    guest.memory_mb = identity.memoryMb;
  }
  if (Object.keys(guest).length > 0) {
    projected.config = { ...(projected.config ?? {}), guest };
  }

  const keptMetadata = {};
  for (const key of ['fly_release_id', 'fly_release_version', 'fly_process_group']) {
    if (metadata[key] !== undefined && metadata[key] !== null) keptMetadata[key] = metadata[key];
  }
  if (Object.keys(keptMetadata).length > 0) {
    projected.config = { ...(projected.config ?? {}), metadata: keptMetadata };
  }

  if (source.image_ref && typeof source.image_ref === 'object') {
    projected.image_ref = { repository: String(source.image_ref.repository ?? '') };
  }

  return projected;
}

/**
 * Project one provider egress allocation into the capture shape.
 *
 * `fly ips list --json` uses PascalCase keys (`ID`, `Address`, `Type`,
 * `Region`, `CreatedAt`), while the Machines API uses snake_case. Reading
 * `allocation.address` from that output yields null for every
 * allocation, which the redaction layer would then report as
 * "unresolved" — an allocation that exists and is invisible.
 *
 * @param {unknown} raw an allocation object from the provider
 * @returns {{ id: string|null, address: string|null, type: string|null, region: string|null, createdAt: string|null }}
 */
export function projectFlyAllocation(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    id: firstNonEmpty(source.ID, source.id),
    address: firstNonEmpty(source.Address, source.address),
    type: firstNonEmpty(source.Type, source.type),
    region: firstNonEmpty(source.Region, source.region),
    createdAt: firstNonEmpty(source.CreatedAt, source.created_at),
  };
}

/**
 * The first non-empty string of a list of candidates.
 *
 * @param {unknown[]} candidates
 * @returns {string|null}
 */
function firstNonEmpty(...candidates) {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (typeof candidate === 'object') continue;
    const text = String(candidate).trim();
    if (text) return text;
  }
  return null;
}

/**
 * Build the capture document from the provider payloads.
 *
 * The capture is the INPUT to the evidence build, so it carries the raw
 * egress addresses the redaction layer needs to fingerprint. It is
 * therefore not an artifact to commit: it is written outside source
 * control (the CLI refuses a path inside a git working tree).
 *
 * It fails closed. A Machine that cannot be attributed to an app, or
 * that carries no provider id, aborts the capture instead of being
 * dropped: an inventory that silently omits a Machine it could not
 * attribute is an inventory that lies about the size of the organisation.
 * The same holds for the egress allocations: a payload that is not a
 * list aborts the capture, because an unread allocation list that
 * becomes an empty one prices egress at zero dollars.
 *
 * @param {object} input
 * @param {string} input.organisation
 * @param {string} input.capturedAt ISO-8601 capture time
 * @param {Array<object>} input.apps [{ name, machines: [...], allocations: [...] }]
 * @returns {object} the capture document
 */
export function buildFlyInventoryCapture({ organisation, capturedAt, apps } = {}) {
  const entries = Array.isArray(apps) ? apps : [];
  if (entries.length === 0) {
    throw new Error(
      'the capture read no apps; an unreadable app list is not an organisation with nothing in it',
    );
  }

  const captured = entries.map((entry) => {
    const name = String(entry?.name ?? '').trim();
    if (!name) {
      throw new Error('the capture read an app with no name, so nothing can be attributed to it');
    }

    const machines = (Array.isArray(entry?.machines) ? entry.machines : []).map((raw) => {
      const projected = projectFlyMachine(raw, name);
      if (!projected.id) {
        throw new Error(
          `the capture read a machine of app "${name}" with no provider id, so it cannot be identified`,
        );
      }
      return projected;
    });

    const allocations = Array.isArray(entry?.allocations)
      ? entry.allocations.map(projectFlyAllocation)
      : null;
    if (allocations === null) {
      throw new Error(
        `the capture read the egress allocations of app "${name}" in a shape that is not a list, so its egress cost cannot be priced`,
      );
    }

    return {
      name,
      machines,
      egress: {
        addresses: allocations.map((allocation) => allocation.address).filter(Boolean),
        allocations,
      },
    };
  });

  return {
    organisation: String(organisation ?? ''),
    capturedAt: String(capturedAt ?? ''),
    apps: captured,
  };
}

/**
 * The `fly` commands this tool is allowed to run. Every entry is a READ.
 *
 * The capture needs three of them and nothing else. The list is an
 * ALLOWLIST on purpose: a comment saying "this only runs read-only
 * commands" is a promise, and a promise is not a check. A command that is
 * not on this list is refused BEFORE the process starts, so a later change
 * that reaches for `fly machines delete` or `fly ips release` fails loudly
 * instead of mutating production.
 */
export const READ_ONLY_FLY_COMMANDS = Object.freeze([
  'apps list',
  'machines list',
  'ips list',
]);

/**
 * Is this `fly` command a read?
 *
 * The command is the first two arguments: `fly machines list --app x` is
 * `machines list`. Anything else — a mutating subcommand, a command with
 * no subcommand at all — is not on the allowlist and is not a read.
 *
 * @param {string[]} args the fly arguments, without the `fly` binary
 * @returns {boolean} true when the command is on the read-only allowlist
 */
export function isReadOnlyFlyCommand(args) {
  const parts = (Array.isArray(args) ? args : []).map((value) => String(value ?? '').trim());
  const command = `${parts[0] ?? ''} ${parts[1] ?? ''}`.trim().replace(/\s+/g, ' ');
  return READ_ONLY_FLY_COMMANDS.includes(command);
}

/**
 * Refuse a `fly` command that is not on the read-only allowlist.
 *
 * @param {string[]} args the fly arguments, without the `fly` binary
 * @returns {void}
 * @throws {Error} when the command is not a read
 */
export function assertReadOnlyFlyCommand(args) {
  if (isReadOnlyFlyCommand(args)) return;
  const command = ['fly', ...(Array.isArray(args) ? args : [])].join(' ');
  throw new Error(
    `refusing to run \`${command}\`: the right-sizing tool may only run read-only fly commands ` +
      `(${READ_ONLY_FLY_COMMANDS.join(', ')})`,
  );
}

/**
 * Run a read-only `fly` command and parse its JSON output.
 *
 * The capture only ever runs read-only commands (`apps list`,
 * `machines list`, `ips list`), and that is now ENFORCED rather than
 * asserted: `assertReadOnlyFlyCommand` refuses anything else before the
 * process starts.
 *
 * @param {string[]} args the fly arguments, without the `fly` binary
 * @param {Function} [exec] the process runner, injected by tests
 * @returns {unknown} the parsed JSON output
 */
export function runFlyJson(args, exec = execFileSync) {
  assertReadOnlyFlyCommand(args);
  const command = ['fly', ...args].join(' ');
  let stdout;
  try {
    stdout = exec('fly', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    throw new Error(`\`${command}\` failed: ${stderr || error?.message || 'unknown error'}`);
  }
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`\`${command}\` did not return JSON: ${error.message}`);
  }
}

/**
 * Capture the WHOLE organisation, read-only.
 *
 * Every app in the organisation is read, because an inventory that only
 * covers the declared apps cannot prove that the declared apps are all
 * there is. The app list is the only entry point: the app name lives in
 * the request path for everything else, so a Machine read without it
 * cannot be attributed to anything.
 *
 * @param {object} [options]
 * @param {string[]} [options.onlyApps] read only these apps
 * @param {Function} [options.runJson] the command runner, injected by tests
 * @param {string} [options.capturedAt] the capture time
 * @returns {object} the capture document
 */
export function captureFlyOrganisation({ onlyApps = [], runJson = runFlyJson, capturedAt } = {}) {
  const appList = runJson(['apps', 'list', '--json']);
  const listed = (Array.isArray(appList) ? appList : []).map((entry) => ({
    name: firstNonEmpty(entry?.Name, entry?.name) ?? '',
    organisation: firstNonEmpty(entry?.Organization?.Slug, entry?.organization?.slug) ?? '',
  }));

  const selected = listed.filter((entry) => entry.name);
  if (selected.length === 0) {
    throw new Error('`fly apps list` returned no app names, so the organisation cannot be read');
  }
  const wanted = onlyApps.length > 0 ? selected.filter((entry) => onlyApps.includes(entry.name)) : selected;
  if (wanted.length === 0) {
    throw new Error('no requested app exists in the organisation');
  }

  const apps = wanted.map((entry) => ({
    name: entry.name,
    machines: runJson(['machines', 'list', '--app', entry.name, '--json']),
    allocations: runJson(['ips', 'list', '--app', entry.name, '--json']),
  }));

  return buildFlyInventoryCapture({
    organisation: wanted.find((entry) => entry.organisation)?.organisation ?? '',
    capturedAt: capturedAt ?? new Date().toISOString(),
    apps,
  });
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
    String(target?.environment ?? ''),
  ].join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/**
 * The environments this tool can scope a change to.
 */
export const RIGHT_SIZING_ENVIRONMENTS = Object.freeze(['production', 'staging']);

/**
 * Resolve the app scope of one environment.
 *
 * WHY THIS EXISTS
 * ---------------
 * A change with no environment has no scope. The evidence document is
 * ORGANISATION-wide — it holds the staging apps and the production apps
 * together — so nothing in it says which environment a Machine belongs
 * to. Without this, a staging Machine can be authorised by an operator
 * who believes they are working in production, and a production Machine
 * can be authorised by an operator who believes they are in staging.
 *
 * The scope comes from the ENVIRONMENT MANIFEST, not from a name
 * pattern: the manifest names the platform app and the health-probe app
 * of each environment, and those are the apps an environment owns.
 *
 * @param {string} environmentId
 * @returns {{ environment: string, apps: string[], otherEnvironment: string, otherApps: string[] }}
 */
export function resolveEnvironmentScope(environmentId) {
  const id = String(environmentId ?? '').trim();
  if (!RIGHT_SIZING_ENVIRONMENTS.includes(id)) {
    throw new Error(
      `unknown environment "${id}" — expected one of ${RIGHT_SIZING_ENVIRONMENTS.join(' or ')}`,
    );
  }
  const facts = buildEnvironmentFacts(id);
  const otherId = id === 'production' ? 'staging' : 'production';
  const otherFacts = buildEnvironmentFacts(otherId);
  return {
    environment: id,
    apps: [facts.platformApp, facts.healthProbeApp].filter(Boolean),
    otherEnvironment: otherId,
    otherApps: [otherFacts.platformApp, otherFacts.healthProbeApp].filter(Boolean),
  };
}

/**
 * Resolve the app scope of the named environment, or the reason it could
 * not be read.
 *
 * A scope that cannot be read is never an empty scope: the refusal is
 * reported, not swallowed.
 *
 * @param {string} environment
 * @returns {{ scope: object|null, error: string|null }}
 */
function resolveScope(environment) {
  if (!environment) return { scope: null, error: null };
  try {
    return { scope: resolveEnvironmentScope(environment), error: null };
  } catch (error) {
    return { scope: null, error: error.message };
  }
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
 * Evaluate a health read.
 *
 * ONE reader for "is this service healthy". The preflight asks it BEFORE a
 * change; the post-change verification asks it AFTER one. A rule that
 * lives in two places is two rules, and the copy nobody re-reads is the
 * one that drifts.
 *
 * @param {unknown} health the health read: { routes: [{ path, ok }] }
 * @param {{ context?: string }} [options] the wording of the messages
 * @returns {Array<{ code: string, message: string }>} the blockers
 */
export function evaluateHealthRead(health, { context = 'for the change' } = {}) {
  const blockers = [];

  // A health read that failed is not a health read that found nothing.
  if (health === null || health === undefined) {
    blockers.push(blocker('health-unreadable', `no health read was supplied ${context}`));
    return blockers;
  }
  const routes = Array.isArray(health.routes) ? health.routes : [];
  if (routes.length === 0) {
    blockers.push(
      blocker('health-unreadable', `the health read ${context} contains no route, so it proves nothing`),
    );
  }
  for (const route of routes) {
    if (route?.ok !== true) {
      blockers.push(
        blocker('unhealthy-route', `route ${String(route?.path ?? '(unnamed)')} is not healthy`),
      );
    }
  }
  return blockers;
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
 * @param {string} [input.environment] the environment the change is
 *   scoped to; a change with no environment has no scope and is refused
 * @param {object|null} [input.scope] the resolved app scope of that
 *   environment: { environment, apps, otherEnvironment, otherApps }
 * @param {string|null} [input.scopeError] why the scope could not be read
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
  environment = '',
  scope = null,
  scopeError = null,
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

  // A change must be SCOPED. The evidence document spans the whole
  // organisation, so the environment is the only thing that says whether
  // the target belongs to the environment the operator is working in.
  const environmentId = String(environment ?? '').trim();
  if (!environmentId) {
    blockers.push(
      blocker(
        'environment-implicit',
        'no environment was named, so the change has no scope — name the environment the change is made in',
      ),
    );
  } else if (scopeError) {
    blockers.push(blocker('environment-unknown', scopeError));
  } else if (!scope || String(scope.environment ?? '') !== environmentId) {
    blockers.push(
      blocker(
        'environment-unreadable',
        `the app scope of the ${environmentId} environment could not be read, so the target cannot be placed`,
      ),
    );
  } else if (app && scope.otherApps.includes(String(app.name ?? ''))) {
    blockers.push(
      blocker(
        'environment-mismatch',
        `app ${app.name} belongs to the ${scope.otherEnvironment} environment, not to ${environmentId}`,
      ),
    );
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
      const allowlistedHits = Array.isArray(egress.allowlistedFingerprints)
        ? egress.allowlistedFingerprints
        : [];
      if (allowlistedHits.length > 0) {
        blockers.push(
          blocker('egress-allowlisted', `the egress allocation of app ${id} is allowlisted, so it is retained`),
        );
      } else {
        blockers.push(
          blocker(
            'egress-nothing-to-deallocate',
            `app ${id} holds no static egress allocation to deallocate: ${egress.reason ?? 'no reason recorded'}`,
          ),
        );
      }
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
  for (const entry of evaluateHealthRead(health, { context: 'for the change' })) {
    blockers.push(blocker(entry.code, entry.message));
  }

  // A change with no rollback is a change that cannot be undone — and a
  // rollback that cannot restore THIS target cannot undo it either. The
  // gate checks the rollback against the object it has to restore: Fly
  // cannot restore a deleted Machine, so the rollback is a recreate path
  // (app, region, size); a deallocated address comes back as a DIFFERENT
  // address, so the rollback is a reallocation and it carries the
  // allowlist change that the new address forces.
  const rollbackResult = evaluateRollback({
    rollback,
    kind,
    targetId: id,
    evidence,
  });
  for (const entry of rollbackResult.blockers) {
    blockers.push(blocker(entry.code, entry.message));
  }

  return {
    ok: blockers.length === 0,
    blockers,
    environment: environmentId,
    nonce:
      blockers.length === 0
        ? computeConfirmationNonce({ evidence, target: { ...target, environment: environmentId } })
        : '',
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
 * @param {string} input.environment the environment the change is scoped to
 * @returns {{ ok: boolean, blockers: Array<object>, plan: object|null }}
 */
export function planMachineDeletion({ evidence, machineId, preflight, nonce, environment = '' }) {
  const blockers = [];

  // The plan is scoped. A plan without an environment could be executed
  // against the wrong one, and a plan whose environment disagrees with
  // the preflight it was built from is a plan for a different change.
  const environmentId = String(environment ?? '').trim();
  if (!environmentId) {
    blockers.push(
      blocker('environment-implicit', 'no environment was named, so the plan has no scope'),
    );
  } else if (preflight && String(preflight.environment ?? '') !== environmentId) {
    blockers.push(
      blocker(
        'environment-mismatch',
        `the preflight was made in the ${preflight.environment || '(unscoped)'} environment, but this plan is for ${environmentId}`,
      ),
    );
  }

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
    target: { kind: TARGET_KIND.MACHINE, id, environment: environmentId },
  });
  if (String(nonce ?? '') !== expected) {
    blockers.push(
      blocker(
        'nonce-mismatch',
        `the confirmation nonce does not match this target, this environment and this evidence snapshot (expected ${expected})`,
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
      environment: environmentId,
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
 * @param {string} input.environment the environment the change is scoped to
 * @returns {{ ok: boolean, blockers: Array<object>, plan: object|null }}
 */
export function planEgressDeallocation({ evidence, appName, preflight, nonce, environment = '' }) {
  const blockers = [];

  const environmentId = String(environment ?? '').trim();
  if (!environmentId) {
    blockers.push(
      blocker('environment-implicit', 'no environment was named, so the plan has no scope'),
    );
  } else if (preflight && String(preflight.environment ?? '') !== environmentId) {
    blockers.push(
      blocker(
        'environment-mismatch',
        `the preflight was made in the ${preflight.environment || '(unscoped)'} environment, but this plan is for ${environmentId}`,
      ),
    );
  }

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
    target: { kind: TARGET_KIND.EGRESS, id, environment: environmentId },
  });
  if (String(nonce ?? '') !== expected) {
    blockers.push(
      blocker(
        'nonce-mismatch',
        `the confirmation nonce does not match this target, this environment and this evidence snapshot (expected ${expected})`,
      ),
    );
  }

  const app = findAppInEvidence(evidence, id);
  if (!app) {
    blockers.push(blocker('target-unknown', `the evidence contains no app named ${id}`));
  } else {
    const audited = Array.isArray(app.egress?.fingerprints) ? app.egress.fingerprints : [];
    if (audited.length === 0) {
      blockers.push(
        blocker(
          'egress-nothing-to-deallocate',
          `the evidence holds no static egress allocation for app ${id}, so there is nothing to deallocate`,
        ),
      );
    }
  }

  if (blockers.length > 0) return { ok: false, blockers, plan: null };

  return {
    ok: true,
    blockers: [],
    plan: {
      action: 'deallocate-egress',
      environment: environmentId,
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
/**
 * Project a capture into the shape the PRICE TABLE reads.
 *
 * The projection is shared by the evidence and the reconciliation on
 * purpose. The two artifacts report the same organisation, so they must
 * not price it twice from two projections that could drift: one would
 * say a Machine costs $6.70 and the other $13.39, and neither would be
 * wrong on its own terms.
 *
 * An app whose egress allocation list could not be read contributes an
 * UNREAD marker rather than an empty list, because an unread list is
 * not an empty one and an empty one prices egress at zero dollars.
 *
 * @param {object} capture the provider capture
 * @returns {{ apps: Array<object>, machines: Array<object>, allocations: Array<object> }}
 */
export function projectCaptureForPricing(capture) {
  const apps = [];
  const machines = [];
  const allocations = [];

  for (const entry of Array.isArray(capture?.apps) ? capture.apps : []) {
    const name = String(entry?.name ?? '');
    const appMachines = [];

    for (const raw of Array.isArray(entry?.machines) ? entry.machines : []) {
      // The SAME reader the capture projection used, so the price is
      // computed from the size the capture recorded and not from a
      // second reading of the payload that can disagree with it.
      const identity = readFlyMachineVmIdentity(raw);
      const machine = {
        id: String(raw?.id ?? ''),
        app: name,
        state: String(raw?.state ?? '').toLowerCase(),
        cpuKind: identity?.cpuKind ?? null,
        cpus: identity?.cpus ?? null,
        memoryMb: identity?.memoryMb ?? null,
      };
      appMachines.push(machine);
      machines.push(machine);
    }

    const egressRead = Array.isArray(entry?.egress?.allocations);
    const appAllocations = egressRead
      ? entry.egress.allocations.map((allocation) => ({ ...allocation, app: name }))
      : null;
    if (appAllocations) {
      for (const allocation of appAllocations) allocations.push(allocation);
    } else {
      allocations.push({ app: name, unread: true });
    }

    apps.push({ name, machines: appMachines, allocations: appAllocations, egressRead });
  }

  return { apps, machines, allocations };
}

/**
 * Price a capture and decide what the account can be.
 *
 * One place computes the cost, the eligibility and the billing summary,
 * so the evidence document and the reconciliation record cannot disagree
 * about what the organisation costs.
 *
 * @param {object} capture the provider capture
 * @returns {object} the pricing projection, cost, eligibility and billing
 */
function priceCapture(capture) {
  const projection = projectCaptureForPricing(capture);
  const cost = estimateMonthlyCost({
    machines: projection.machines,
    allocations: projection.allocations,
  });
  const eligibility = evaluateFreePlanEligibility({
    cost,
    machines: projection.machines,
  });
  return {
    ...projection,
    cost,
    eligibility,
    billing: buildBillingSummary({ cost, eligibility }),
  };
}

/**
 * Build the inventory (the versioned evidence document) from a capture.
 *
 * The document carries the BILLING summary the approved design puts in
 * it, because a right-sizing artifact that says what the organisation
 * looks like but not what it costs leaves the operator to price it by
 * hand — and a hand-priced number is exactly the kind of number that
 * gets compared with an invoice.
 *
 * @param {object} input
 * @param {object} input.capture the provider capture
 * @param {object} input.topology the declared topology
 * @param {object} [input.pricing] a pre-computed pricing projection
 * @returns {object} the evidence document
 */
export function buildInventory({ capture, topology, pricing = null }) {
  const apps = [];
  for (const entry of Array.isArray(capture?.apps) ? capture.apps : []) {
    const name = String(entry?.name ?? '');
    const machines = parseFlyMachines(entry?.machines).map((machine) => {
      const classified = classifyFlyMachine(machine, topology);
      return { ...machine, ...classified };
    });
    const egress = redactEgressAllocation(
      { app: name, allocations: entry?.egress?.allocations ?? [], addresses: entry?.egress?.addresses ?? [] },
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
        types: egress.types ?? {},
        planIncludedFingerprints: egress.planIncludedFingerprints ?? [],
        planIncludedCount: egress.planIncludedCount ?? 0,
      },
    });
  }
  return buildRightSizingEvidence({
    capturedAt: capture?.capturedAt ?? '',
    organisation: capture?.organisation ?? '',
    apps,
    billing: (pricing ?? priceCapture(capture)).billing,
  });
}

/**
 * Reconcile the live topology against the declared topology and the Fly
 * price table (AC5).
 *
 * The inventory says what the organisation IS; the reconciliation says
 * what that costs and whether it could ever be free. It is the first
 * artefact that puts the number on the table, so it has to be honest
 * about the parts it could not read:
 *
 *   - the estimate is a FLOOR. Extensions, data transfer, certificates,
 *     the support plan and the rootfs size of a stopped Machine are named
 *     as unresolved rather than guessed, because the invoice is the only
 *     source for them.
 *   - COMPUTE ELIGIBILITY IS NOT ACCOUNT ELIGIBILITY. A topology can fit
 *     the free compute allowance and still be ineligible because the
 *     account carries static egress IPs, which the credit does not cover.
 *   - the verdict is computed AGAINST the free-tier allowance. Which plan
 *     the organisation is actually on is not exposed by the API, so the
 *     record says that rather than implying a plan it cannot read.
 *   - no raw egress address reaches the record. The capture carries them;
 *     the reconciliation carries counts and types.
 *
 * @param {object} input
 * @param {object} input.capture the provider capture
 * @param {object} input.topology the declared topology
 * @param {object} [input.topologySource] where the declared topology came from
 * @param {string} [input.generatedAt] ISO-8601 time of the reconciliation
 * @returns {object} the reconciliation record
 */
export function buildReconciliation({ capture, topology, topologySource = null, generatedAt = '' } = {}) {
  const pricing = priceCapture(capture);
  const evidence = buildInventory({ capture, topology, pricing });
  const classifications = new Map();
  const processGroups = new Map();
  for (const app of evidence.apps ?? []) {
    for (const machine of app.machines ?? []) {
      classifications.set(machine.id, machine.classification);
      processGroups.set(machine.id, machine.processGroup ?? null);
    }
  }

  const apps = [];
  const allMachines = pricing.machines;
  const allAllocations = pricing.allocations;
  const unreadEgressApps = [];
  let readAllocationCount = 0;

  for (const entry of pricing.apps) {
    const name = entry.name;
    const declared = topology?.apps && Object.hasOwn(topology.apps, name);
    const declaration = declared ? topology.apps[name] : null;
    const declaredGroups = Array.isArray(declaration?.processGroups) ? declaration.processGroups : [];

    const machines = entry.machines.map((machine) => ({
      ...machine,
      processGroup: processGroups.get(String(machine.id)) ?? null,
      classification: classifications.get(String(machine.id)) ?? 'unknown',
    }));

    const egressRead = entry.egressRead;
    const allocations = egressRead ? entry.allocations : [];
    if (egressRead) {
      readAllocationCount += allocations.length;
    } else {
      // The capture carries no readable allocation list for this app, so
      // its egress cost is UNKNOWN — not zero. The marker keeps the
      // section unresolved instead of pricing it at $0.
      unreadEgressApps.push(name);
    }

    const started = machines.filter((machine) => isStartedMachineState(machine.state));
    const stopped = machines.filter((machine) => !isStartedMachineState(machine.state));
    const evidenceApp = (evidence.apps ?? []).find((app) => app.name === name);

    const differences = [];
    if (!declared) {
      differences.push('the app is not declared by the repository, so no live Machine of it can be proven unused');
    }
    for (const machine of machines) {
      if (machine.classification === MACHINE_CLASSIFICATION.STALE) {
        differences.push(`machine ${machine.id} is a stopped Machine of an undeclared app — a removal candidate`);
      }
      if (machine.classification === MACHINE_CLASSIFICATION.CANARY) {
        differences.push(`machine ${machine.id} runs but does not match the declared shape of "${name}"`);
      }
    }
    for (const machine of started) {
      const declaredMemory = declaredGroups.find(
        (declaredGroup) => declaredGroup?.name === machine.processGroup,
      )?.memoryMb;
      if (Number.isFinite(declaredMemory) && Number(machine.memoryMb) !== Number(declaredMemory)) {
        differences.push(
          `the live runtime of "${name}" runs at ${machine.memoryMb} MB while the repository declares ${declaredMemory} MB`,
        );
      }
    }
    if (stopped.length > 0 && declared) {
      differences.push(
        `${stopped.length} stopped Machine(s) of "${name}" match the declared shape: rollback material that still bills its rootfs`,
      );
    }
    // The egress decision is compared against the DECISION ENUM, not
    // against a word the enum does not contain. The old comparison
    // (`!== 'unused'`) was true for every decision there is, so every
    // app in the organisation was reported as carrying an egress
    // difference - including the apps whose allocations are retained for
    // a documented reason and have nothing to reconcile.
    const egressDecision = String(evidenceApp?.egress?.decision ?? '');
    if (egressDecision === EGRESS_DECISION.DEALLOCATE || egressDecision === EGRESS_DECISION.UNRESOLVED) {
      differences.push(
        `the egress of "${name}" is ${egressDecision}: ${evidenceApp?.egress?.reason ?? 'no reason recorded'}`,
      );
    }

    apps.push({
      name,
      declared: Boolean(declared),
      declaredProcessGroups: declaredGroups,
      machineCount: machines.length,
      startedMachineCount: started.length,
      stoppedMachineCount: stopped.length,
      classifications: {
        'declared-runtime': machines.filter((m) => m.classification === MACHINE_CLASSIFICATION.DECLARED_RUNTIME).length,
        canary: machines.filter((m) => m.classification === MACHINE_CLASSIFICATION.CANARY).length,
        stale: machines.filter((m) => m.classification === MACHINE_CLASSIFICATION.STALE).length,
        unknown: machines.filter((m) => m.classification === MACHINE_CLASSIFICATION.UNKNOWN).length,
      },
      liveMemoryMb: started.reduce((total, machine) => total + (Number(machine.memoryMb) || 0), 0),
      machines,
      egress: {
        allocationCount: allocations.length,
        read: egressRead,
        types: allocations.reduce((counts, allocation) => {
          const type = String(allocation?.type ?? 'unknown');
          return { ...counts, [type]: (counts[type] ?? 0) + 1 };
        }, {}),
        decision: evidenceApp?.egress?.decision ?? 'unresolved',
        reason:
          evidenceApp?.egress?.reason ??
          (egressRead
            ? null
            : 'the capture carries no readable egress allocation list for this app, so its egress cost is unknown, not zero'),
      },
      differences,
    });
  }

  const cost = estimateMonthlyCost({ machines: allMachines, allocations: allAllocations });
  const eligibility = evaluateFreePlanEligibility({ cost, machines: allMachines });

  return {
    schemaVersion: 1,
    generatedAt: String(generatedAt ?? ''),
    organisation: String(capture?.organisation ?? ''),
    capturedAt: String(capture?.capturedAt ?? ''),
    topologySource: topologySource ?? { kind: 'unspecified' },
    apps,
    totals: {
      apps: apps.length,
      machines: allMachines.length,
      startedMachines: allMachines.filter((machine) => isStartedMachineState(machine.state)).length,
      stoppedMachines: allMachines.filter((machine) => !isStartedMachineState(machine.state)).length,
      egressAllocations: readAllocationCount,
      unreadEgressApps,
      staticEgressAllocations: allAllocations.filter(
        (allocation) => String(allocation?.type ?? '').toLowerCase().startsWith('egress_'),
      ).length,
      liveMemoryMb: allMachines
        .filter((machine) => isStartedMachineState(machine.state))
        .reduce((total, machine) => total + (Number(machine.memoryMb) || 0), 0),
    },
    cost,
    eligibility,
    billing: pricing.billing,
    notes: [
      'the estimate is a floor: extensions, data transfer, certificates, the support plan and the rootfs size of a stopped Machine are named as unresolved in `cost`',
      'the eligibility verdict is computed against the free-tier allowance; the plan the organisation is actually on is not exposed by the API',
      'compute eligibility and account eligibility are reported separately because the free plan credit does not cover static egress IPs, extensions or support plans',
    ],
  };
}

/**
 * Evaluate a post-change read.
 *
 * WHY THIS EXISTS
 *
 * The preflight refuses a change when production is unhealthy BEFORE it
 * happens. The post-change read was only RECORDED: a health check that came
 * back DOWN after a resize was written into the evidence as a section that
 * was "read", and `verify` exited 0. AC6 asks for a POST-CHANGE HEALTH
 * VERIFICATION, and a recorder is not a verification — a failed trial left
 * behind a record that looked exactly like a successful one.
 *
 * So the post-change read is judged by the same rules the preflight uses,
 * plus the three that only make sense after a change:
 *
 *   - production must be AVAILABLE: the health read must be present, carry
 *     routes, and every route must be ok (the preflight's own rules);
 *   - production must be STABLE: no OOM and no restart since the pre-read;
 *   - the read must be COMPLETE: a section that could not be read proves
 *     nothing, so it is a blocker and not a gap in the record;
 *   - the read must be LATER than the pre-read: a read taken before the
 *     change (or at the same instant) describes the organisation as it was
 *     BEFORE the change, so it proves nothing about it.
 *   - the read must be OF the organisation that was changed: a read of
 *     another organisation is a read of another organisation, whatever its
 *     contents look like;
 *   - the read must COVER the organisation: it has to name every app the
 *     pre-change read covered, because a read that skips an app says
 *     nothing about that app.
 *
 * The headroom THRESHOLD is deliberately not judged here. It differs per
 * surface and only Tom can accept it, so the record carries the observed
 * numbers and names that judgement as ungraded instead of inventing a
 * threshold the task never agreed.
 *
 * @param {object} [input]
 * @param {object|null} [input.postRead] the post-change read
 * @param {string|null} [input.preReadCapturedAt] the capture time of the
 *   PRE-change read (the evidence document's own capture time). The order
 *   of the two reads is what makes the second one a POST-change read, so
 *   a judgement without it cannot be made.
 * @param {string|null} [input.preReadOrganisation] the organisation the
 *   PRE-change read describes. Without it the two reads cannot be matched
 *   to each other at all.
 * @param {string[]|null} [input.preReadAppNames] the apps the PRE-change
 *   read covered. The post-change read has to cover the same apps.
 * @returns {{ ok: boolean, blockers: Array<{ code: string, message: string }> }}
 */
export function evaluatePostChangeRead({
  postRead,
  preReadCapturedAt = null,
  preReadOrganisation = null,
  preReadAppNames = null,
} = {}) {
  const blockers = [];
  const read =
    postRead && typeof postRead === 'object' && !Array.isArray(postRead) ? postRead : null;

  if (!read) {
    blockers.push(
      blocker('post-read-missing', 'no post-change read was supplied, so the change cannot be verified'),
    );
    return { ok: false, blockers };
  }
  if (!String(read.capturedAt ?? '').trim()) {
    blockers.push(
      blocker(
        'post-read-missing',
        'the post-change read carries no capture time, so it cannot be matched to the change',
      ),
    );
  }

  // CHRONOLOGY. A post-change read is only a post-change read if it was
  // taken AFTER the pre-change read. Handing `verify` the pre-read — or a
  // read from before the trial — proves nothing about the change, and the
  // record would carry a "verified" verdict stamped with a time before the
  // trial began. The order of the two reads is the thing that makes the
  // second one a verification, so it is judged, not assumed.
  const postReadAt = parseTimestamp(read.capturedAt);
  const preReadAt = parseTimestamp(preReadCapturedAt);
  if (preReadAt === null) {
    blockers.push(
      blocker(
        'post-read-order-unprovable',
        'the pre-change read carries no readable capture time, so the order of the two reads cannot be established',
      ),
    );
  } else if (postReadAt === null) {
    blockers.push(
      blocker(
        'post-read-order-unprovable',
        'the post-change read carries a capture time that cannot be read, so the order of the two reads cannot be established',
      ),
    );
  } else if (postReadAt <= preReadAt) {
    blockers.push(
      blocker(
        'post-read-not-after-change',
        `the post-change read was captured at ${String(read.capturedAt)}, which is not after the pre-change read at ${String(preReadCapturedAt)}, so it describes the organisation as it was BEFORE the change`,
      ),
    );
  }

  // IDENTITY. A post-change read is only evidence of the changed
  // organisation if it is a read OF that organisation. The read has to
  // name the organisation it describes, and that name has to be the one
  // the change was made in: a read of another organisation is a read of
  // another organisation, however healthy and stable it looks, and its
  // capture time is later than the pre-read's for reasons that have
  // nothing to do with the trial.
  const postOrganisation = String(read.organisation ?? '').trim();
  const preOrganisation = String(preReadOrganisation ?? '').trim();
  if (!preOrganisation) {
    blockers.push(
      blocker(
        'post-read-organisation-unprovable',
        'the pre-change read names no organisation, so the organisation the post-change read describes cannot be established',
      ),
    );
  } else if (!postOrganisation) {
    blockers.push(
      blocker(
        'post-read-organisation-unknown',
        'the post-change read names no organisation, so it cannot be matched to the organisation that was changed',
      ),
    );
  } else if (postOrganisation.toLowerCase() !== preOrganisation.toLowerCase()) {
    blockers.push(
      blocker(
        'post-read-organisation-mismatch',
        `the post-change read describes organisation ${postOrganisation}, but the change was made in ${preOrganisation}`,
      ),
    );
  }

  // COVERAGE. The post-change read is the SAME read as the pre-change
  // read: the same organisation, the same apps. A read that names only
  // some of the organisation's apps says nothing about the ones it
  // skipped, so it cannot verify the whole change.
  const preApps = Array.isArray(preReadAppNames)
    ? preReadAppNames.map((name) => String(name ?? '').trim()).filter(Boolean)
    : [];
  const postApps = topologyAppNames(read.topology);
  if (postApps === null) {
    if (read.topology !== null && read.topology !== undefined) {
      blockers.push(
        blocker(
          'post-read-incomplete',
          "the post-change read's topology names no app list, so it cannot be matched to the organisation that was changed",
        ),
      );
    }
  } else {
    const missing = preApps.filter(
      (name) => !postApps.some((seen) => seen.toLowerCase() === name.toLowerCase()),
    );
    if (missing.length > 0) {
      blockers.push(
        blocker(
          'post-read-app-absent',
          `the post-change read does not name ${missing.join(', ')}, which the pre-change read covered, so it proves nothing about them`,
        ),
      );
    }
  }

  // Availability: the same rules the preflight applies before a change.
  for (const entry of evaluateHealthRead(read.health ?? null, { context: 'after the change' })) {
    blockers.push(blocker(entry.code, entry.message));
  }

  // Completeness: a section that could not be read proves nothing.
  for (const name of ['topology', 'events', 'memory']) {
    const value = read[name];
    if (value === null || value === undefined) {
      blockers.push(
        blocker(
          'post-read-incomplete',
          `the post-change read has no ${name} section, so it proves nothing`,
        ),
      );
    } else if (Array.isArray(value) && value.length === 0) {
      blockers.push(
        blocker(
          'post-read-incomplete',
          `the post-change read's ${name} section is empty, so it proves nothing`,
        ),
      );
    }
  }

  // Stability. The counters are the ones SINCE the pre-read, so a Machine
  // that restarted before the trial is not counted against it.
  const events = read.events;
  if (events && typeof events === 'object' && !Array.isArray(events)) {
    const ooms = typeof events.ooms === 'number' && Number.isFinite(events.ooms) ? events.ooms : null;
    const restarts =
      typeof events.restarts === 'number' && Number.isFinite(events.restarts) ? events.restarts : null;
    if (ooms === null || restarts === null) {
      blockers.push(
        blocker(
          'post-read-incomplete',
          "the post-change read's events section carries no oom and restart counters, so it proves nothing",
        ),
      );
    } else {
      if (ooms > 0) {
        blockers.push(
          blocker('production-unstable', `the post-change read records ${ooms} OOM event(s) after the change`),
        );
      }
      if (restarts > 0) {
        blockers.push(
          blocker(
            'production-unstable',
            `the post-change read records ${restarts} restart(s) after the change`,
          ),
        );
      }
    }
  }

  return { ok: blockers.length === 0, blockers };
}

/**
 * The app names a topology section carries.
 *
 * A topology is an app list, so the apps it names are the whole of what
 * it covers. A topology whose app list cannot be read covers nothing, and
 * a caller has to be able to tell "no apps" from "no list" — so an
 * unreadable list is null and an empty list is null too.
 *
 * @param {unknown} topology the topology section of a read
 * @returns {string[]|null} the app names, or null when the list cannot be read
 */
function topologyAppNames(topology) {
  if (Array.isArray(topology)) {
    const names = topology.map((entry) => String(entry?.name ?? '').trim()).filter(Boolean);
    return names.length > 0 ? names : null;
  }
  if (!topology || typeof topology !== 'object') return null;
  const apps = topology.apps;
  if (!Array.isArray(apps)) return null;
  const names = apps.map((entry) => String(entry?.name ?? '').trim()).filter(Boolean);
  return names.length > 0 ? names : null;
}

/**
 * The headroom facts a post-change read carries, for the record.
 *
 * The threshold is the operator's judgement (only Tom can accept it, and it
 * differs per surface), so the record carries the numbers and says the
 * judgement is ungraded. A gap that is named is a gap; a gap that is
 * rounded to "fine" is not.
 *
 * @param {unknown} memory the post-read's memory section
 * @returns {{ limitMb: number, peakWorkingSetMb: number, peakRatio: number }|null}
 */
export function headroomFacts(memory) {
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return null;
  const limitMb = memory.limitMb;
  const peakWorkingSetMb = memory.peakWorkingSetMb;
  if (typeof limitMb !== 'number' || typeof peakWorkingSetMb !== 'number') return null;
  if (!Number.isFinite(limitMb) || !Number.isFinite(peakWorkingSetMb) || limitMb <= 0) return null;
  return {
    limitMb,
    peakWorkingSetMb,
    peakRatio: Math.round((peakWorkingSetMb / limitMb) * 1000) / 1000,
  };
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
 * @returns {object} the evidence with `change.postRead` and
 *   `change.verification` set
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

  // The post-change read is JUDGED, not only filed. A failed verification
  // is recorded as a failed verification.
  //
  // The evidence document IS the pre-change read: its capture time is the
  // moment the organisation was read BEFORE the change. The verification
  // is only about the changed organisation if the post-read was taken
  // after it, so the order is judged rather than assumed.
  //
  // The evidence also says WHICH organisation was read and WHICH apps it
  // covered. The post-read is judged against those facts: a read of
  // another organisation, or a read that skips one of the organisation's
  // apps, proves nothing about the change — and both of those reads pass
  // every other check, so without this judgement they read as a
  // successful trial.
  const preReadAppNames = Array.isArray(evidence?.apps)
    ? evidence.apps.map((app) => app?.name ?? '')
    : null;
  const verification = evaluatePostChangeRead({
    postRead: read,
    preReadCapturedAt: evidence?.capturedAt ?? null,
    preReadOrganisation: evidence?.organisation ?? null,
    preReadAppNames,
  });

  const change = evidence?.change && typeof evidence.change === 'object' ? evidence.change : {};
  const updated = {
    ...evidence,
    change: {
      ...change,
      verifiedAt: String(read.capturedAt ?? ''),
      verification: {
        status: verification.ok ? 'verified' : 'failed',
        judged: ['availability', 'stability', 'completeness', 'chronology', 'identity', 'coverage'],
        unjudged: ['headroom-threshold'],
        preReadCapturedAt: String(evidence?.capturedAt ?? ''),
        postReadCapturedAt: String(read.capturedAt ?? ''),
        organisation: String(evidence?.organisation ?? ''),
        postReadOrganisation: String(read.organisation ?? ''),
        headroom: headroomFacts(read.memory),
        blockers: verification.blockers,
      },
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
 * The surfaces a sizing trial can target.
 *
 * The shared config path, the production overlay path and the app name
 * all come from the environment manifest's artefact layout, so the CLI
 * does not carry a second copy of the file names. A second copy is what
 * drifts: an overlay renamed in the repo would leave the CLI rendering a
 * path that no longer exists.
 *
 * @param {string} environmentId
 * @returns {Record<string, {shared: string, overlay: string, app: string}>}
 */
export function candidateSurfaces(environmentId = 'production') {
  const facts = buildEnvironmentFacts(environmentId);
  const artefacts = facts.artefacts;
  return {
    platform: {
      shared: artefacts.flyConfig.shared,
      overlay: artefacts.flyConfig.overlay,
      app: facts.platformApp,
    },
    'health-probe': {
      shared: artefacts.healthProbeFlyConfig.shared,
      overlay: artefacts.healthProbeFlyConfig.overlay,
      app: facts.healthProbeApp,
    },
  };
}

/**
 * The table each line of a rendered config belongs to.
 *
 * @param {string[]} lines
 * @returns {string[]} the table name per line (null before any table)
 */
function tableContextFor(lines) {
  const contexts = [];
  let table = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const arrayMatch = /^\[\[([^\]]+)\]\]$/.exec(trimmed);
    const tableMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (arrayMatch) {
      table = arrayMatch[1];
      contexts.push(table);
      continue;
    }
    if (tableMatch) {
      table = tableMatch[1];
      contexts.push(table);
      continue;
    }
    contexts.push(table);
  }
  return contexts;
}

/**
 * Prove that two rendered configs differ ONLY in the VM memory.
 *
 * This is the check the sizing trial rests on. A candidate config that
 * changed anything else — a process group, a check, an env value — would
 * be a different deployment wearing a smaller machine's clothes, and the
 * evidence gathered from it would describe something nobody deployed.
 *
 * @param {string} baseline the rendered COMMITTED production config
 * @param {string} candidate the rendered candidate config
 * @returns {{ok: boolean, reason: string|null, changed: Array<object>}}
 */
export function diffVmMemoryOnly(baseline, candidate) {
  const baselineLines = baseline.split('\n');
  const candidateLines = candidate.split('\n');
  if (baselineLines.length !== candidateLines.length) {
    return {
      ok: false,
      reason:
        `the candidate render has ${candidateLines.length} lines and the committed render has ` +
        `${baselineLines.length} — a candidate that changes the shape of the config is not a ` +
        'memory candidate',
      changed: [],
    };
  }
  const contexts = tableContextFor(baselineLines);
  const changed = [];
  for (let index = 0; index < baselineLines.length; index += 1) {
    if (baselineLines[index] === candidateLines[index]) continue;
    const memory =
      /^\s*memory\s*=/.test(baselineLines[index]) &&
      /^\s*memory\s*=/.test(candidateLines[index]);
    const memoryMb =
      /^\s*memory_mb\s*=/.test(baselineLines[index]) &&
      /^\s*memory_mb\s*=/.test(candidateLines[index]);
    if ((!memory && !memoryMb) || contexts[index] !== 'vm') {
      return {
        ok: false,
        reason:
          `line ${index + 1} differs and is not a VM memory line: ` +
          `${baselineLines[index].trim()} -> ${candidateLines[index].trim()}`,
        changed,
      };
    }
    changed.push({
      line: index + 1,
      baseline: baselineLines[index].trim(),
      candidate: candidateLines[index].trim(),
    });
  }
  return { ok: true, reason: null, changed };
}

/**
 * Read the VM memory a rendered config declares.
 *
 * @param {string} rendered
 * @returns {number|null} the size in megabytes, or null when the config
 *   declares no `[[vm]]` memory
 */
export function readVmMemoryMb(rendered) {
  const lines = rendered.split('\n');
  let inVm = false;
  let memory = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[\[vm\]\]$/.test(trimmed)) {
      inVm = true;
      continue;
    }
    if (inVm && /^\[/.test(trimmed)) inVm = false;
    if (!inVm) continue;
    const memoryMb = /^\s*memory_mb\s*=\s*(\d+)\s*$/.exec(line);
    if (memoryMb) return Number(memoryMb[1]);
    const size = /^\s*memory\s*=\s*'([^']+)'/.exec(line);
    if (size) memory = parseMemoryMb(size[1]);
  }
  return memory;
}

/**
 * Build the candidate production config for a sizing trial.
 *
 * The candidate is the COMMITTED production overlay plus ONE `[[vm]]`
 * memory block. Nothing else is touched, and the proof that nothing else
 * is touched is the diff: every line that differs between the committed
 * render and the candidate render must be a VM memory line inside the
 * `[[vm]]` block. A candidate that changed anything else is refused
 * rather than written.
 *
 * @param {{surface: string, memoryMb: number, environmentId?: string, repoRoot?: string}} options
 * @returns {{record: object, candidate: string}}
 */
export function buildCandidateConfig({
  surface,
  memoryMb,
  environmentId = 'production',
  repoRoot = repoRootDir(),
}) {
  const surfaces = candidateSurfaces(environmentId);
  const target = surfaces[surface];
  if (!target) {
    throw new Error(
      `unknown surface "${surface}" — expected one of ${Object.keys(surfaces).join(' or ')}`,
    );
  }
  if (!Number.isInteger(memoryMb) || memoryMb <= 0) {
    throw new Error(
      `${memoryMb} is not a Fly VM size — expected a positive whole number of megabytes`,
    );
  }
  if (!target.overlay) {
    throw new Error(
      `the ${environmentId} environment has no overlay for the ${surface} surface — a candidate ` +
        'is derived from the committed overlay, and there is none',
    );
  }

  const sharedPath = resolve(repoRoot, target.shared);
  const overlayPath = resolve(repoRoot, target.overlay);
  const overlayText = readFileSync(overlayPath, 'utf8');
  const candidateOverlayText = `${overlayText.replace(/\s+$/, '')}\n\n[[vm]]\n  memory = '${formatMemoryMb(
    memoryMb,
  )}'\n`;

  const baseline = renderFlyConfig({ sharedPath, overlayPath, environment: environmentId });
  const candidate = renderFlyConfig({
    sharedPath,
    overlayPath,
    overlayText: candidateOverlayText,
    environment: environmentId,
  });
  const diff = diffVmMemoryOnly(baseline.rendered, candidate.rendered);

  const record = {
    schemaVersion: 1,
    surface,
    environment: environmentId,
    app: target.app,
    sharedConfig: target.shared,
    overlay: target.overlay,
    baselineMemoryMb: readVmMemoryMb(baseline.rendered),
    candidateMemoryMb: memoryMb,
    onlyVmMemoryChanged: diff.ok,
    changedLines: diff.changed,
    refusal: diff.reason,
    rollback: {
      overlay: target.overlay,
      note:
        'the committed overlay is the only source of the production size — restore it and ' +
        're-render to roll back',
    },
    candidateConfig: null,
  };

  return { record, candidate: candidate.rendered };
}

/**
 * Write a candidate config to disk.
 *
 * The file is owner-only: a candidate config is production topology, and
 * it must never be mistaken for the committed production config, so it
 * is written outside the working tree (the CLI refuses any path inside
 * it) and it is not world-readable.
 *
 * @param {string} path
 * @param {string} text
 * @returns {string} the absolute path written
 */
export function writeCandidateConfig(path, text) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, { encoding: 'utf8', mode: 0o600 });
  return target;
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
    if (command === 'capture') {
      const out = String(args.out ?? '');
      if (!out) {
        throw new Error('`capture` needs `--out <file>` to write the capture to');
      }
      const root = findGitRoot(out);
      if (root) {
        throw new Error(
          `refusing to write the capture to ${out}: it is inside the git working tree ${root}, and a capture carries raw egress addresses`,
        );
      }
      const onlyApps = String(args.apps ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      const capture = captureFlyOrganisation({ onlyApps });
      writeJsonFile(out, capture, 0o600);
      const machineCount = capture.apps.reduce((total, app) => total + app.machines.length, 0);
      console.error(
        `wrote ${out} (${capture.apps.length} app(s), ${machineCount} machine(s)) — keep it outside source control`,
      );
      return 0;
    }

    if (command === 'topology') {
      if (args.out) {
        const root = findGitRoot(String(args.out));
        if (root) {
          throw new Error(
            `refusing to write the derived topology to ${args.out}: it is inside the git ` +
              `working tree ${root}, and a committed topology file would be a second copy of ` +
              'the configuration it is derived from — the drift this command exists to remove',
          );
        }
      }
      const topology = buildDeclaredTopology({ repoRoot: repoRootDir() });
      if (args.out) {
        writeJsonFile(String(args.out), topology);
        console.error(`wrote ${args.out}`);
      } else {
        process.stdout.write(`${JSON.stringify(topology, null, 2)}\n`);
      }
      return 0;
    }

    if (command === 'inventory') {
      const capture = readJsonFile(String(args.capture ?? ''));
      const { topology, source } = resolveTopologyInput(args.topology);
      const evidence = buildInventory({ capture, topology });
      console.error(
        `topology: ${source.kind === DERIVED_TOPOLOGY ? 'derived from the committed configuration' : source.path}`,
      );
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
      const environment = String(args.environment ?? '').trim();
      const scope = resolveScope(environment);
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
        environment,
        scope: scope.scope,
        scopeError: scope.error,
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
      const environment = String(args.environment ?? '').trim();
      const scope = resolveScope(environment);
      const preflight = evaluatePreflight({
        evidence,
        target,
        now: args.now ? new Date(String(args.now)) : new Date(),
        rollback,
        health,
        environment,
        scope: scope.scope,
        scopeError: scope.error,
      });
      const plan =
        kind === TARGET_KIND.MACHINE
          ? planMachineDeletion({
              evidence,
              machineId: String(args.machine ?? ''),
              preflight,
              nonce: String(args.confirm ?? ''),
              environment,
            })
          : planEgressDeallocation({
              evidence,
              appName: String(args.app ?? ''),
              preflight,
              nonce: String(args.confirm ?? ''),
              environment,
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
      // A FAILED verification is evidence and is recorded — but it is not a
      // success, so the command says so in its exit code. A trial that left
      // production unhealthy must not read as a green run.
      const verification = updated.change?.verification;
      if (verification && verification.status !== 'verified') {
        for (const entry of verification.blockers ?? []) {
          console.error(`::error::${entry.code}: ${entry.message}`);
        }
        console.error(
          '::error::the post-change verification FAILED — roll back to the committed size before recording a pass',
        );
        return 1;
      }
      return 0;
    }

    if (command === 'candidate-config') {
      const surface = String(args.surface ?? '');
      const environmentId = String(args.environment ?? 'production');
      const out = args.out ? String(args.out) : null;
      if (!surface) {
        throw new Error('`candidate-config` needs `--surface platform|health-probe`');
      }
      if (!args['memory-mb']) {
        throw new Error('`candidate-config` needs `--memory-mb <megabytes>`');
      }
      if (out) {
        const root = findGitRoot(out);
        if (root) {
          throw new Error(
            `refusing to write the candidate config to ${out}: it is inside the git working tree ` +
              `${root}, and a candidate config must never be mistaken for the committed ` +
              'production config',
          );
        }
      }
      const { record, candidate } = buildCandidateConfig({
        surface,
        memoryMb: Number(args['memory-mb']),
        environmentId,
      });
      if (!record.onlyVmMemoryChanged) {
        process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
        return 1;
      }
      if (out) {
        record.candidateConfig = writeCandidateConfig(out, candidate);
      }
      process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
      return 0;
    }

    if (command === 'reconcile') {
      const capture = readJsonFile(String(args.capture ?? ''));
      const { topology, source } = resolveTopologyInput(args.topology);
      const record = buildReconciliation({
        capture,
        topology,
        topologySource: source,
        generatedAt: args.now ? String(args.now) : new Date().toISOString(),
      });
      if (args.out) {
        writeJsonFile(String(args.out), record);
        console.error(`wrote ${args.out}`);
      } else {
        process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
      }
      return 0;
    }

    console.error(
      '::error::usage: right-size-fly.mjs <capture|topology|inventory|reconcile|preflight|delete-machine|deallocate-egress|verify|candidate-config> [flags]',
      '::error::note: preflight, delete-machine and deallocate-egress require --environment <production|staging>',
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
