/**
 * fly-right-sizing.mjs — provider parsing and redaction for the Fly
 * right-sizing evidence (task 2de2673e, "Right-size Fly infrastructure").
 *
 * WHY THIS EXISTS
 *
 * The right-sizing task needs an inventory of the whole Fly organisation
 * before anything may be resized or deleted: which apps exist, which
 * Machines belong to a declared runtime, which are leftovers, how much
 * memory each carries, and which static egress allocations are still
 * referenced by an external allowlist.
 *
 * The repository cannot answer any of that on its own — Fly owns live app,
 * Machine, release, egress and billing state — so the operator reads it from
 * the provider and the repository must then turn it into something it can
 * reason about and, later, act on.
 *
 * WHAT THIS MODULE IS, AND IS NOT
 *
 * This module is the PARSING AND REDACTION layer only. It reads provider
 * payloads and produces the versioned evidence shape the tech design
 * defines. It does not talk to Fly, it does not mutate anything, and it
 * never decides to delete a Machine.
 *
 * The two rules that shape every function here:
 *
 *   1. UNREADABLE IS NEVER EMPTY. A payload this module cannot understand
 *      yields "unknown"/"unresolved", never "nothing to clean up". An
 *      inventory that silently drops what it failed to read is worse than
 *      no inventory: it would let the operator believe the organisation is
 *      smaller than it is.
 *
 *   2. STATE IS NOT STALENESS PROOF. A stopped Machine is not a stale
 *      Machine. Stopped canaries and stopped Machines of a retired app are
 *      also the rollback material for a deployment that went wrong, so the
 *      classification is DERIVED FROM THE DECLARED TOPOLOGY, and only a
 *      Machine that is provably outside the declared topology AND stopped
 *      is a cleanup candidate.
 *
 * REDACTION
 *
 * The evidence artifact is committed and pasted into task comments on a
 * public repository, so it may never carry a raw address, a token or a
 * secret. Addresses are reduced to fingerprints by the shared
 * egress-allowlist-facts module, so the capture side and the comparison
 * side derive the identity the same way — a checker carrying its own copy
 * of the identity rule could agree with a drifted capture.
 *
 * Provider IDs are kept: a Machine ID is what proves WHICH object was
 * assessed, and it is not a secret.
 *
 * Pure Node, no deps.
 */

import { isIP } from 'node:net';

import { ipFingerprint } from './egress-allowlist-facts.mjs';
import { classifyEgressAllocationType, EGRESS_ALLOCATION_KIND } from './fly-cost-model.mjs';

/**
 * The version of the evidence shape this module produces and accepts.
 *
 * An evidence document that carries a different version is REFUSED, not
 * best-effort parsed: the whole point of the versioned shape is that a
 * reader can tell what the fields mean, and a reader who cannot tell must
 * not act on it.
 */
export const EVIDENCE_SCHEMA_VERSION = 1;

/**
 * How a Machine is classified against the declared topology.
 *
 * - declared-runtime: it IS a declared runtime Machine. Never a cleanup
 *   candidate, in any state.
 * - canary: it belongs to a declared app but is NOT the declared runtime
 *   shape — an extra released Machine of a declared app.
 * - stale: it belongs to an app the repository does not declare (a retired
 *   per-service TOML) and it is stopped.
 * - unknown: everything else, including anything unreadable.
 */
export const MACHINE_CLASSIFICATION = Object.freeze({
  DECLARED_RUNTIME: 'declared-runtime',
  CANARY: 'canary',
  STALE: 'stale',
  UNKNOWN: 'unknown',
});

/**
 * What the operator may do with a static egress allocation.
 *
 * - retain: it is referenced (allowlisted, or owned by a live dependency).
 * - deallocate: it is not allowlisted and its owner confirmed it is unused.
 * - unresolved: not enough is known. This is the default, and it is the
 *   only safe default for an allocation.
 */
export const EGRESS_DECISION = Object.freeze({
  RETAIN: 'retain',
  DEALLOCATE: 'deallocate',
  UNRESOLVED: 'unresolved',
});

/**
 * The Machine states in which the Machine is still doing (or about to do)
 * something. A Machine in one of these is not a cleanup candidate.
 */
export const ACTIVE_MACHINE_STATES = Object.freeze([
  'created',
  'starting',
  'started',
  'stopping',
  'replacing',
  'restoring',
]);

/**
 * The Machine states in which the Machine is not serving.
 *
 * "stopped" is the only state a cleanup candidate may have: it is the
 * state the tech design names ("remove stopped/canary Machines"), and it
 * is the state in which a Machine is neither serving nor on its way to
 * serve.
 */
export const STOPPED_MACHINE_STATE = 'stopped';

/**
 * The classifications that may EVER be a cleanup candidate. A
 * declared-runtime Machine and an unknown Machine are excluded by
 * construction, not by a later check.
 */
export const REMOVABLE_CLASSIFICATIONS = Object.freeze([
  MACHINE_CLASSIFICATION.CANARY,
  MACHINE_CLASSIFICATION.STALE,
]);

/**
 * Is this Machine state active?
 *
 * @param {unknown} state
 * @returns {boolean}
 */
export function isActiveMachineState(state) {
  return ACTIVE_MACHINE_STATES.includes(String(state ?? '').trim().toLowerCase());
}

/**
 * The first non-empty string of a list of candidates.
 *
 * @param {unknown[]} candidates
 * @returns {string|null}
 */
function firstString(candidates) {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (typeof candidate === 'object') continue;
    const text = String(candidate).trim();
    if (text) return text;
  }
  return null;
}

/**
 * Parse one Machine out of a provider payload.
 *
 * THE PROVIDER DOES NOT EMIT THE SHAPE THIS FUNCTION USED TO EXPECT.
 *
 * `fly machines list --json` and `GET /v1/apps/<app>/machines` return a
 * Machine whose shape is:
 *
 *   - the app name ONLY in the request path — the payload carries no
 *     `app` at all, so a capture must inject it or the Machine cannot be
 *     attributed to anything;
 *   - `config.guest.memory_mb` for the memory of the guest;
 *   - `config.metadata.fly_release_id` for the release;
 *   - `config.metadata.fly_process_group` for the process group.
 *
 * There is no `release_id` and no `config.process_groups[]` in that
 * payload. A parser that reads only those two places reads EVERY Machine
 * in the organisation as null-valued, and an inventory built from it looks
 * empty while the organisation is fully running — the worst possible
 * failure for a tool whose job is to prove what exists.
 *
 * So this function reads the provider-native places FIRST and still
 * accepts the older `config.process_groups[]` shape, because the Machines
 * API has emitted both and a parser that understands only one of them
 * reads half the organisation as empty.
 *
 * The console process group is not a runtime — it is an operator's shell —
 * so it is never the process group of record.
 *
 * A payload that carries no ID cannot identify an assessed object, so it
 * is refused outright: an evidence record that names no object proves
 * nothing about it.
 *
 * @param {unknown} raw a Machine object from the provider
 * @returns {{
 *   id: string,
 *   app: string|null,
 *   state: string,
 *   release: string|null,
 *   processGroup: string|null,
 *   memoryMb: number|null,
 *   createdAt: string|null,
 *   image: string|null,
 * }|null} the normalised Machine, or null when it cannot be used
 */
/**
 * Read the VM IDENTITY of a provider Machine payload: its size, its CPU
 * shape and its process group.
 *
 * The provider has emitted two shapes for the same facts: the
 * provider-native `config.guest` block and the older
 * `config.process_groups[]` app group. BOTH are read, and the shape that
 * carries the field wins, because a reader that knows only one of them
 * reads every Machine of the other shape as having no size — and a
 * Machine with no size cannot be priced and cannot be compared with the
 * size the repository declared.
 *
 * This is the ONE reader of that fact. The capture projection, the
 * Machine parser and the pricing projection all call it, so the three
 * cannot disagree about how big a Machine is. A second reader is a
 * second source of truth: it reads a field the first one could read and
 * reports it as missing, and the cost model then prices a Machine the
 * capture already sized as UNREADABLE.
 *
 * A payload that carries no ID cannot identify an assessed object, so it
 * is refused outright.
 *
 * @param {unknown} raw a Machine object from the provider
 * @returns {{id: string, state: string, processGroup: string|null, memoryMb: number|null, cpuKind: string|null, cpus: number|null}|null}
 */
export function readFlyMachineVmIdentity(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id ?? raw.machine_id ?? '').trim();
  if (!id) return null;

  const config = raw.config && typeof raw.config === 'object' ? raw.config : {};
  const guest = config.guest && typeof config.guest === 'object' ? config.guest : {};
  const metadata = config.metadata && typeof config.metadata === 'object' ? config.metadata : {};
  const groups = Array.isArray(config.process_groups) ? config.process_groups : [];
  const appGroup =
    groups.find(
      (group) => group && typeof group === 'object' && String(group.type ?? '').toLowerCase() === 'app',
    ) ??
    groups.find((group) => group && typeof group === 'object' && Boolean(group.name)) ??
    null;

  const memoryMb = Number(appGroup?.memory_mb ?? guest.memory_mb ?? config.memory_mb ?? Number.NaN);
  const cpus = Number(appGroup?.cpus ?? guest.cpus ?? config.cpus ?? Number.NaN);
  const cpuKind = [appGroup?.cpu_kind, guest.cpu_kind, config.cpu_kind].find(
    (value) => typeof value === 'string' && value.trim() !== '',
  );
  const processGroup = [metadata.fly_process_group, appGroup?.name].find(
    (value) => typeof value === 'string' && value.trim() !== '',
  );

  return {
    id,
    state: String(raw.state ?? '').trim().toLowerCase(),
    processGroup: processGroup ? processGroup.trim() : null,
    memoryMb: Number.isFinite(memoryMb) && memoryMb > 0 ? memoryMb : null,
    cpuKind: cpuKind ? cpuKind.trim() : null,
    cpus: Number.isFinite(cpus) && cpus > 0 ? cpus : null,
  };
}

export function parseFlyMachine(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const identity = readFlyMachineVmIdentity(raw);
  if (!identity) return null;

  const config = raw.config && typeof raw.config === 'object' ? raw.config : {};
  const metadata = config.metadata && typeof config.metadata === 'object' ? config.metadata : {};
  const env = config.env && typeof config.env === 'object' ? config.env : {};

  const image =
    typeof raw.image_ref === 'string'
      ? raw.image_ref
      : firstString([raw.image_ref?.repository, raw.image_ref?.tag]);

  return {
    id: identity.id,
    app: firstString([raw.app?.name, raw.app, raw.app_name]),
    state: identity.state,
    release: firstString([metadata.fly_release_id, raw.release_id, raw.release?.id]),
    processGroup: identity.processGroup ?? firstString([env.FLY_PROCESS_GROUP]),
    memoryMb: identity.memoryMb,
    createdAt: firstString([raw.created_at, raw.createdAt]),
    image,
  };
}

/**
 * Parse a provider Machine list.
 *
 * @param {unknown} raw
 * @returns {Array<object>} the parsed Machines; unreadable entries are
 *   dropped, and the caller is expected to notice the count difference.
 */
export function parseFlyMachines(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.machines) ? raw.machines : [];
  const parsed = [];
  for (const entry of list) {
    const machine = parseFlyMachine(entry);
    if (machine) parsed.push(machine);
  }
  return parsed;
}

/**
 * Does this Machine match the declared runtime shape of its app?
 *
 * The declared shape is the set of process groups the repository renders
 * for that app, with the memory each one is declared to have. A Machine of
 * a declared app that carries a different shape is not the declared
 * runtime: it is an extra released Machine — a canary, or the Machine left
 * behind by a rolled-back release.
 *
 * @param {object} machine a parsed Machine
 * @param {object} declaration the declared app shape
 * @returns {boolean}
 */
function matchesDeclaredShape(machine, declaration) {
  const declaredGroups = Array.isArray(declaration?.processGroups) ? declaration.processGroups : [];
  if (declaredGroups.length === 0) return false;
  if (!machine.processGroup) return false;

  const declared = declaredGroups.find(
    (group) => String(group?.name ?? '') === machine.processGroup,
  );
  if (!declared) return false;

  const declaredMemory = Number(declared.memoryMb);
  if (!Number.isFinite(declaredMemory)) return true;
  if (!Number.isFinite(machine.memoryMb)) return false;

  return declaredMemory === machine.memoryMb;
}

/**
 * Classify one Machine against the declared topology.
 *
 * The classification is derived, and the derivation is deliberately narrow:
 *
 *   - an ACTIVE Machine of a DECLARED app that matches the declared shape
 *     is a declared runtime — never removable;
 *   - an ACTIVE Machine of a DECLARED app that does NOT match the declared
 *     shape is a canary, but it is still running, so it is not removable
 *     yet;
 *   - a STOPPED Machine of a DECLARED app is UNKNOWN, not stale: a
 *     stopped Machine of a live app is rollback material, and "stopped"
 *     alone is not evidence that it is unreferenced;
 *   - a STOPPED Machine of an app the repository does not declare is
 *     stale — that is the only shape of proof the repository can carry
 *     without the operator;
 *   - an ACTIVE Machine of an UNDECLARED app is UNKNOWN: it is running
 *     something, and the repository cannot prove it is unused.
 *
 * @param {object} machine a parsed Machine
 * @param {object} topology
 * @param {object} topology.apps map of app name -> { processGroups: [{ name, memoryMb }] }
 * @returns {{ classification: string, evidence: string[] }}
 */
export function classifyFlyMachine(machine, topology) {
  const apps = topology?.apps && typeof topology.apps === 'object' ? topology.apps : {};
  const appName = String(machine?.app ?? '');
  const declaration = appName && Object.hasOwn(apps, appName) ? apps[appName] : null;
  const state = String(machine?.state ?? '').trim().toLowerCase();
  const active = isActiveMachineState(state);

  if (!machine?.id) {
    return {
      classification: MACHINE_CLASSIFICATION.UNKNOWN,
      evidence: ['machine has no provider id, so it cannot be identified'],
    };
  }

  if (!declaration) {
    if (state === STOPPED_MACHINE_STATE) {
      return {
        classification: MACHINE_CLASSIFICATION.STALE,
        evidence: [
          `app "${appName || '(unnamed)'}" is not declared by the repository and the machine is stopped`,
          'removal still requires the documented app/release, creation reason, lack of routing and preserved declared count',
        ],
      };
    }
    return {
      classification: MACHINE_CLASSIFICATION.UNKNOWN,
      evidence: [
        active
          ? `app "${appName || '(unnamed)'}" is not declared by the repository and the machine is ${state}; a running machine of an undeclared app is not provably unused`
          : `app "${appName || '(unnamed)'}" is not declared by the repository and the machine is ${state || '(state unreadable)'}`,
      ],
    };
  }

  if (active) {
    if (matchesDeclaredShape(machine, declaration)) {
      return {
        classification: MACHINE_CLASSIFICATION.DECLARED_RUNTIME,
        evidence: [
          `machine ${machine.id} is the declared runtime of app "${appName}" (process group ${machine.processGroup}, ${machine.memoryMb ?? 'unknown'} MB)`,
        ],
      };
    }
    return {
      classification: MACHINE_CLASSIFICATION.CANARY,
      evidence: [
        `machine ${machine.id} runs app "${appName}" but does not match the declared shape (process group ${machine.processGroup ?? 'unknown'}, ${machine.memoryMb ?? 'unknown'} MB)`,
        `the machine is ${state}, so it is still active and is not a cleanup candidate`,
      ],
    };
  }

  if (state === STOPPED_MACHINE_STATE) {
    if (matchesDeclaredShape(machine, declaration)) {
      return {
        classification: MACHINE_CLASSIFICATION.UNKNOWN,
        evidence: [
          `machine ${machine.id} is stopped but matches the declared runtime shape of app "${appName}"; a stopped machine of a declared app is rollback material, not proof of staleness`,
        ],
      };
    }
    return {
      classification: MACHINE_CLASSIFICATION.CANARY,
      evidence: [
        `machine ${machine.id} is a stopped extra machine of declared app "${appName}" (process group ${machine.processGroup ?? 'unknown'}, ${machine.memoryMb ?? 'unknown'} MB)`,
        `removal still requires the documented app/release, creation reason, lack of routing and preserved declared count`,
      ],
    };
  }

  return {
    classification: MACHINE_CLASSIFICATION.UNKNOWN,
    evidence: [
      `machine ${machine.id} of app "${appName}" is in state "${state || '(unreadable)'}", which is neither active nor stopped, so it is not classifiable`,
    ],
  };
}

/**
 * Is this classification a cleanup candidate at all?
 *
 * @param {string} classification
 * @returns {boolean}
 */
export function isRemovableClassification(classification) {
  return REMOVABLE_CLASSIFICATIONS.includes(classification);
}

/**
 * May this Machine be removed?
 *
 * A candidate must be classified removable AND stopped. A canary that is
 * still running is serving something.
 *
 * @param {{ classification: string, state: string }} record
 * @returns {boolean}
 */
export function isCleanupCandidate(record) {
  if (!isRemovableClassification(record?.classification)) return false;
  return String(record?.state ?? '').trim().toLowerCase() === STOPPED_MACHINE_STATE;
}

/**
 * Reduce one static egress allocation to fingerprints, owners and a
 * decision.
 *
 * The decision is derived, and it fails closed:
 *
 *   - an allocation whose addresses are ALLOWLISTED is retained — an
 *     allowlist entry is a live dependency;
 *   - an allocation is deallocated only when EVERY address is confirmed
 *     unused by its owner AND none of them is allowlisted;
 *   - an allocation with no readable addresses is UNRESOLVED. An
 *     allocation the provider would not describe is not an allocation
 *     with nothing attached to it.
 *
 * THE ALLOCATION TYPE IS PART OF THE AUDIT.
 *
 * The provider gives every allocation a type, and the type says whether
 * the address can be deallocated at all: a static egress IP and a
 * dedicated IPv4 can, a shared IPv4 and the anycast IPv6 ship with every
 * app and cannot. An audit that drops the type asks the operator to
 * confirm the useless — it puts the plan-included addresses of an app
 * into the same list as the static egress IPs, so "4 of 4 address(es)
 * have no owner confirmation that they are unused" reads as four things
 * to act on when two of them cannot be acted on at all.
 *
 * So the allocations are PARTITIONED by type: the plan-included ones are
 * recorded and counted, and the audit (the decision, the allowlist
 * check, the owner confirmation) speaks about the rest. An allocation
 * whose type the price table does not name is NOT dismissed with the
 * plan-included ones: it stays in the audited set and is named, because
 * an allocation nobody can classify is not an allocation nobody has to
 * look at.
 *
 * @param {unknown} allocation { app, allocations: [{ type, address }] } or { app, addresses: [...] }
 * @param {object} context
 * @param {string[]} context.allowlistedFingerprints fingerprints that appear in a live allowlist
 * @param {Record<string, string>} context.ownersByFingerprint fingerprint -> dependency owner
 * @param {string[]} context.confirmedUnusedFingerprints fingerprints whose owner confirmed them unused
 * @returns {{ fingerprints: string[], owners: string[], decision: string }}
 */
export function redactEgressAllocation(allocation, context = {}) {
  const allowlisted = new Set(context.allowlistedFingerprints ?? []);
  const ownersByFingerprint = context.ownersByFingerprint ?? {};
  const confirmedUnused = new Set(context.confirmedUnusedFingerprints ?? []);

  const entries = readEgressAllocationEntries(allocation);

  const types = {};
  const audited = [];
  const planIncluded = [];
  const unclassifiedTypes = [];

  for (const entry of entries) {
    const typeKey = String(entry.type ?? '').trim().toLowerCase() || 'unknown';
    types[typeKey] = (types[typeKey] ?? 0) + 1;

    const kind = classifyEgressAllocationType(entry.type);
    const fingerprint = ipFingerprint(entry.address);
    if (!fingerprint) continue;

    if (kind === EGRESS_ALLOCATION_KIND.PLAN_INCLUDED) {
      if (!planIncluded.includes(fingerprint)) planIncluded.push(fingerprint);
      continue;
    }
    if (kind === EGRESS_ALLOCATION_KIND.UNKNOWN && entry.type) {
      if (!unclassifiedTypes.includes(typeKey)) unclassifiedTypes.push(typeKey);
    }
    if (!audited.includes(fingerprint)) audited.push(fingerprint);
  }

  const fingerprints = audited;
  const owners = [];
  for (const fingerprint of fingerprints) {
    const owner = ownersByFingerprint[fingerprint];
    if (owner && !owners.includes(owner)) owners.push(owner);
  }

  const shared = {
    fingerprints,
    owners,
    types,
    planIncludedFingerprints: planIncluded,
    planIncludedCount: planIncluded.length,
  };

  if (entries.length === 0 || (fingerprints.length === 0 && planIncluded.length === 0)) {
    return {
      ...shared,
      allowlistedFingerprints: [],
      decision: EGRESS_DECISION.UNRESOLVED,
      reason: 'the provider returned no readable address for this allocation, which is not the same as an allocation with nothing attached',
    };
  }

  if (fingerprints.length === 0) {
    return {
      ...shared,
      allowlistedFingerprints: [],
      decision: EGRESS_DECISION.RETAIN,
      reason:
        `every one of the ${planIncluded.length} address(es) is included in the plan and cannot be deallocated, so this app holds no static egress allocation to audit`,
    };
  }

  const unclassifiedNote =
    unclassifiedTypes.length > 0
      ? `; ${unclassifiedTypes.length} allocation type(s) the price table does not name (${unclassifiedTypes.join(', ')}) could not be classified and stay in the audited set`
      : '';

  const allowlistedHits = fingerprints.filter((fingerprint) => allowlisted.has(fingerprint));
  if (allowlistedHits.length > 0) {
    return {
      ...shared,
      allowlistedFingerprints: allowlistedHits,
      decision: EGRESS_DECISION.RETAIN,
      reason: `${allowlistedHits.length} of ${fingerprints.length} address(es) appear in a live allowlist${unclassifiedNote}`,
    };
  }

  const unconfirmed = fingerprints.filter((fingerprint) => !confirmedUnused.has(fingerprint));
  if (unconfirmed.length > 0) {
    return {
      ...shared,
      allowlistedFingerprints: allowlistedHits,
      decision: EGRESS_DECISION.UNRESOLVED,
      reason: `${unconfirmed.length} of ${fingerprints.length} address(es) have no owner confirmation that they are unused${unclassifiedNote}`,
    };
  }

  const unowned = fingerprints.filter((fingerprint) => !ownersByFingerprint[fingerprint]);
  if (unowned.length > 0) {
    return {
      ...shared,
      allowlistedFingerprints: allowlistedHits,
      decision: EGRESS_DECISION.UNRESOLVED,
      reason: `${unowned.length} of ${fingerprints.length} address(es) have no declared dependency owner${unclassifiedNote}`,
    };
  }

  return {
    ...shared,
    allowlistedFingerprints: allowlistedHits,
    decision: EGRESS_DECISION.DEALLOCATE,
    reason: `no address is allowlisted and every owner confirmed the allocation is unused${unclassifiedNote}`,
  };
}

/**
 * Read the allocation entries of one app out of the shape the caller
 * hands over.
 *
 * The typed shape (`allocations: [{ type, address }]`) is the one the
 * capture produces. The untyped shape (`addresses: [...]`) is still
 * accepted, and an address with no type is treated as UNCLASSIFIED —
 * it stays in the audited set rather than being assumed harmless.
 *
 * @param {unknown} allocation
 * @returns {Array<{ type: string, address: string }>}
 */
function readEgressAllocationEntries(allocation) {
  const source = allocation && typeof allocation === 'object' ? allocation : {};
  const typed = Array.isArray(source.allocations) ? source.allocations : null;
  if (typed && typed.length > 0) {
    return typed
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        type: String(entry.type ?? '').trim().toLowerCase(),
        address: String(entry.address ?? '').trim(),
      }));
  }
  const addresses = Array.isArray(source.addresses) ? source.addresses : [];
  return addresses.map((address) => ({ type: '', address: String(address ?? '').trim() }));
}

/**
 * Does this value contain a raw address literal?
 *
 * The evidence artifact is committed and pasted into public task
 * comments, so an address in it is a disclosure. The check is a scan of
 * the serialised value, because the leak usually arrives through a field
 * nobody thought of — a provider note, an error string, a name.
 *
 * @param {unknown} value
 * @returns {string|null} the offending text, or null when there is none
 */
export function findRawAddress(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  if (typeof text !== 'string') return null;

  // The candidate is VALIDATED, not pattern-matched. A loose pattern
  // produces two failure modes that are both worse than a false negative:
  // it misses real addresses (the guard passes a leak through) and it
  // flags ordinary text (an ISO timestamp is not an address). `isIP` is
  // the exact arbiter, so the scan only asks "is this token an address?".
  const runs = text.match(/[0-9A-Fa-f:.%]+/g) ?? [];
  for (const run of runs) {
    for (const candidate of [run, ...run.split(':')]) {
      // A zone index (`fe80::1%eth0`) and brackets (`[2a09::1]`) are
      // decoration around the address, not part of it.
      const bare = candidate.replace(/%.*$/, '').replace(/^\[|\]$/g, '');
      if (isIP(bare) === 4 || isIP(bare) === 6) return bare;
    }
  }
  return null;
}

/**
 * Refuse any value that carries a raw address.
 *
 * @param {unknown} value
 * @param {string} [label]
 * @throws {Error} when a raw address is present
 */
export function assertNoRawAddress(value, label = 'evidence') {
  const found = findRawAddress(value);
  if (found) {
    throw new Error(
      `${label} carries a raw address ("${found}"); evidence may carry fingerprints only`,
    );
  }
}

/**
 * Build the versioned right-sizing evidence document.
 *
 * @param {object} input
 * @param {string} input.capturedAt ISO-8601 capture time
 * @param {string} input.organisation the Fly organisation
 * @param {Array<object>} input.apps the per-app records
 * @param {object} [input.billing]
 * @param {object} [input.change]
 * @returns {object} the evidence document
 */
export function buildRightSizingEvidence(input = {}) {
  const evidence = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    capturedAt: String(input.capturedAt ?? ''),
    organisation: String(input.organisation ?? ''),
    apps: Array.isArray(input.apps) ? input.apps : [],
    change: input.change ?? null,
    billing: input.billing ?? null,
  };
  assertNoRawAddress(evidence, 'right-sizing evidence');
  return evidence;
}

/**
 * Validate an evidence document.
 *
 * A document that fails validation must not be acted on. The checks are
 * the invariants that make the artifact trustworthy:
 *
 *   - the schema version is one this module understands;
 *   - no raw address is present;
 *   - no declared-runtime Machine is marked removable;
 *   - no egress allocation is marked deallocable while one of its
 *     addresses is allowlisted.
 *
 * @param {unknown} evidence
 * @throws {Error} when the document must not be acted on
 */
export function assertRightSizingEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') {
    throw new Error('right-sizing evidence is not an object');
  }
  if (evidence.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    throw new Error(
      `right-sizing evidence carries schema version ${JSON.stringify(evidence.schemaVersion)}; this module understands ${EVIDENCE_SCHEMA_VERSION} only`,
    );
  }

  assertNoRawAddress(evidence, 'right-sizing evidence');

  // A billing section that answers the free-tier question for an account
  // whose cost sections could not be read is a false fact: it claims the
  // account was checked and found ineligible when it was never read.
  const billing = evidence.billing;
  if (billing && typeof billing === 'object') {
    if (
      billing.freeTierStatus === 'unresolved' &&
      billing.freeTierEligible !== null &&
      billing.freeTierEligible !== undefined
    ) {
      throw new Error(
        'right-sizing evidence answers the free-tier question for an account whose cost sections could not be read',
      );
    }
  }

  for (const app of Array.isArray(evidence.apps) ? evidence.apps : []) {
    for (const machine of Array.isArray(app?.machines) ? app.machines : []) {
      if (machine?.classification === MACHINE_CLASSIFICATION.DECLARED_RUNTIME && machine?.removable) {
        throw new Error(
          `right-sizing evidence marks a declared-runtime machine removable (${machine.id ?? 'unknown id'})`,
        );
      }
      if (machine?.removable && !isCleanupCandidate(machine)) {
        throw new Error(
          `right-sizing evidence marks machine ${machine.id ?? 'unknown id'} removable without a removable classification and a stopped state`,
        );
      }
    }
  }

  for (const app of Array.isArray(evidence.apps) ? evidence.apps : []) {
    const egress = app?.egress;
    if (!egress || typeof egress !== 'object') continue;
    if (egress.decision !== EGRESS_DECISION.DEALLOCATE) continue;
    const allowlisted = new Set(egress.allowlistedFingerprints ?? []);
    const clash = (egress.fingerprints ?? []).some((fingerprint) => allowlisted.has(fingerprint));
    if (clash) {
      throw new Error(
        `right-sizing evidence marks an allowlisted egress allocation deallocable (app ${app.name ?? 'unknown'})`,
      );
    }
  }
}

/**
 * The target kinds a rollback can be recorded against.
 */
export const ROLLBACK_TARGET_KIND = Object.freeze({
  MACHINE: 'machine',
  EGRESS: 'egress',
});

/**
 * Evaluate a recorded ROLLBACK against the change it has to be able to undo.
 *
 * WHY THIS EXISTS
 *
 * The preflight's rollback gate used to ask ONE question: does the record
 * carry a non-empty `restore` string? That question cannot tell a rollback
 * from a placeholder. `{"restore": "n/a"}` passed it, while the blocker it
 * emits states the truth out loud — "a change that cannot be undone is not
 * authorised" — from a check that cannot tell whether the change CAN be
 * undone.
 *
 * The two changes this tool can authorise are not symmetric:
 *
 *   - a deleted Machine is GONE. Fly cannot restore it, so the rollback is
 *     a RECREATE path, and a recreate path that names no app, no region
 *     and no size does not recreate the Machine that was deleted;
 *   - a deallocated egress address is GONE and its replacement is a
 *     DIFFERENT address, so the rollback is a reallocation and the
 *     external allowlist has to change with it — the allowlist change is
 *     part of the rollback, not a follow-up task.
 *
 * So the rollback is checked against the TARGET it belongs to: it must
 * name the object it restores, and it must carry the facts a recreate or a
 * reallocation needs. A rollback for a DIFFERENT object is worse than no
 * rollback at all, because it looks like one.
 *
 * @param {object} input
 * @param {object|null} input.rollback the recorded rollback
 * @param {string} input.kind the target kind ('machine' or 'egress')
 * @param {string} input.targetId the exact target id
 * @param {object} input.evidence the evidence document the target is in
 * @returns {{ ok: boolean, blockers: Array<{ code: string, message: string }> }}
 */
export function evaluateRollback({ rollback, kind, targetId, evidence }) {
  const blockers = [];
  const target = String(targetId ?? '').trim();

  if (!rollback || typeof rollback !== 'object' || Array.isArray(rollback)) {
    blockers.push({
      code: 'missing-rollback',
      message: 'no rollback was recorded for this change',
    });
    return { ok: false, blockers };
  }

  if (!String(rollback.restore ?? '').trim()) {
    blockers.push({
      code: 'rollback-incomplete',
      message: 'the rollback names no restore step, so it cannot undo the change',
    });
  }

  const apps = Array.isArray(evidence?.apps) ? evidence.apps : [];

  if (kind === ROLLBACK_TARGET_KIND.MACHINE) {
    let machine = null;
    let owner = null;
    for (const app of apps) {
      for (const entry of Array.isArray(app?.machines) ? app.machines : []) {
        if (String(entry?.id ?? '') === target) {
          machine = entry;
          owner = app;
        }
      }
    }

    const rollbackApp = String(rollback.app ?? '').trim();
    const rollbackMachineId = String(rollback.machineId ?? '').trim();
    const region = String(rollback.region ?? '').trim();
    const memoryMb = Number(rollback.memoryMb);

    if (!rollbackApp) {
      blockers.push({
        code: 'rollback-incomplete',
        message: 'the rollback names no app, so it does not say which app the Machine is recreated in',
      });
    }
    if (!rollbackMachineId) {
      blockers.push({
        code: 'rollback-incomplete',
        message: 'the rollback names no Machine, so it does not say which Machine is recreated',
      });
    }
    if (!region) {
      blockers.push({
        code: 'rollback-incomplete',
        message: 'the rollback names no region, so the Machine cannot be recreated where it ran',
      });
    }
    if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
      blockers.push({
        code: 'rollback-incomplete',
        message:
          'the rollback names no size, so the recreated Machine would not be the Machine that was deleted',
      });
    }
    if (rollbackMachineId && target && rollbackMachineId !== target) {
      blockers.push({
        code: 'rollback-mismatch',
        message: `the rollback restores Machine ${rollbackMachineId}, not ${target}`,
      });
    }
    if (rollbackApp && owner?.name && rollbackApp !== String(owner.name)) {
      blockers.push({
        code: 'rollback-mismatch',
        message: `the rollback restores a Machine of app ${rollbackApp}, but ${target} belongs to ${owner.name}`,
      });
    }
    if (Number.isFinite(memoryMb) && machine?.memoryMb != null && memoryMb !== Number(machine.memoryMb)) {
      blockers.push({
        code: 'rollback-mismatch',
        message: `the rollback recreates ${memoryMb} MB, but ${target} runs at ${machine.memoryMb} MB`,
      });
    }
  } else if (kind === ROLLBACK_TARGET_KIND.EGRESS) {
    const rollbackApp = String(rollback.app ?? '').trim();
    const fingerprints = Array.isArray(rollback.fingerprints)
      ? rollback.fingerprints.map((entry) => String(entry ?? '').trim()).filter(Boolean)
      : [];
    const allowlistChange = String(rollback.allowlistChange ?? '').trim();

    if (!rollbackApp) {
      blockers.push({
        code: 'rollback-incomplete',
        message: 'the rollback names no app, so it does not say which allocation is reallocated',
      });
    }
    if (fingerprints.length === 0) {
      blockers.push({
        code: 'rollback-incomplete',
        message: 'the rollback names no allocation, so it does not say which addresses are reallocated',
      });
    }
    if (!allowlistChange) {
      blockers.push({
        code: 'rollback-incomplete',
        message:
          'the rollback names no allowlist change; a reallocated address is a different address, so the external allowlist has to change with it',
      });
    }
    if (rollbackApp && target && rollbackApp !== target) {
      blockers.push({
        code: 'rollback-mismatch',
        message: `the rollback reallocates the egress of ${rollbackApp}, not of ${target}`,
      });
    }

    const owner = apps.find((app) => String(app?.name ?? '') === target);
    const declared = Array.isArray(owner?.egress?.fingerprints)
      ? owner.egress.fingerprints.map((entry) => String(entry ?? '').trim())
      : [];
    for (const fingerprint of fingerprints) {
      if (declared.length > 0 && !declared.includes(fingerprint)) {
        blockers.push({
          code: 'rollback-mismatch',
          message: `the rollback reallocates ${fingerprint}, which is not an allocation of ${target}`,
        });
      }
    }
  }

  return { ok: blockers.length === 0, blockers };
}

/**
 * The Machines an operator MAY consider removing, and nothing else.
 *
 * @param {object} evidence
 * @returns {Array<object>}
 */
export function cleanupCandidates(evidence) {
  const candidates = [];
  for (const app of Array.isArray(evidence?.apps) ? evidence.apps : []) {
    for (const machine of Array.isArray(app?.machines) ? app.machines : []) {
      if (machine?.removable) candidates.push({ app: app?.name ?? null, ...machine });
    }
  }
  return candidates;
}
