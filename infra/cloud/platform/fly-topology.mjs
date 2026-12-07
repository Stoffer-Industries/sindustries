/**
 * fly-topology.mjs — the DECLARED Fly topology, derived from the
 * committed repository configuration.
 *
 * WHY THIS EXISTS
 * ---------------
 * The right-sizing task decides what may be deleted, and the decision
 * rests on ONE question: is this Machine part of the topology the
 * repository declares? A Machine of an app the repository does not
 * declare, and that is stopped, is a removal candidate; a Machine of a
 * declared app is runtime or rollback material.
 *
 * That question was being answered from a HAND-WRITTEN topology file.
 * A hand-written file is a second copy of the repository's own facts, and
 * the second copy is wrong in the most expensive way possible: a
 * topology that omits a declared app turns that app's stopped Machines
 * into removal candidates, and a topology that invents a size turns
 * every running Machine of that app into a canary.
 *
 * So the declared topology is PRODUCED, not transcribed: it is derived
 * from the very configs Fly deploys, by the very renderer that produces
 * them. The derivation cannot drift from the repository, because it IS
 * the repository.
 *
 * WHAT IS DERIVED, AND FROM WHERE
 * -------------------------------
 *   - the app names of the platform and the health probe come from the
 *     ENVIRONMENT MANIFEST (platform-environments.mjs), and the
 *     rendered config must agree with the manifest — a config that
 *     names another app is refused, not followed;
 *   - the app name of a standalone app comes from its own config,
 *     because the config is that app's source of truth;
 *   - the process groups come from the rendered config's HTTP service
 *     declaration;
 *   - the memory comes from the rendered config's `[[vm]]` block, so a
 *     sizing trial that changed a committed overlay changes the
 *     declared size with it.
 *
 * FAIL CLOSED
 * -----------
 * A missing config, a config with no app name, a config that disagrees
 * with the manifest, a config with no process group, a config with no
 * declared memory, a config with two `[[vm]]` blocks (two machines, and
 * one memory cannot describe both) and two sources claiming the same
 * app are ALL errors. None of them is "skip this app": an omitted app
 * is an app whose stopped Machines look removable.
 *
 * Usage:
 *   node infra/cloud/platform/fly-topology.mjs --json
 *   node infra/cloud/platform/fly-topology.mjs --environment production --json
 *
 * Exit codes:
 *   0 = topology printed
 *   2 = usage error, unreadable config, or a config that cannot be read
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildEnvironmentFacts } from './platform-environment-facts.mjs';
import { parseMemoryMb, renderFlyConfig } from './render-fly-config.mjs';

/** The schema version of the derived topology document. */
export const TOPOLOGY_SCHEMA_VERSION = 1;

/**
 * The Fly apps this repository owns that are NOT part of the
 * consolidated platform.
 *
 * Each entry names the COMMITTED CONFIG that declares the app. The app
 * NAME is read from that config rather than written here: the config is
 * that app's own source of truth, and a second copy of its name is
 * another thing that can drift.
 *
 * The retired per-service staging configs (infra/cloud/fly/tasks-api,
 * budget-api, content-scheduler-api, auto-post-worker) are deliberately
 * NOT here. They configure apps that were destroyed in the 2026-11-07
 * staging consolidation; the retired-app guard
 * (infra/cloud/scripts/tests/retired-staging-apps.test.sh) refuses any
 * operator surface that deploys them.
 */
export const STANDALONE_FLY_CONFIGS = Object.freeze([
  Object.freeze({
    config: 'services/gymtrack-mcp/fly.toml',
    note: 'the gymtrack MCP server is its own Fly app and is not a platform child',
  }),
]);

/**
 * The repository root, derived from this module's own location.
 *
 * @returns {string}
 */
export function repoRootDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

/**
 * Parse the shapes this repository's Fly configs actually use.
 *
 * The parser is deliberately narrow: it reads the top-level `app` key,
 * the HTTP service's `processes` list and the `[[vm]]` memory. A shape
 * it does not understand is an ERROR, never a default: a config that
 * declares its process groups in a way this producer cannot read would
 * otherwise yield an app with no groups, and an app with no groups
 * matches no Machine, and every Machine of it looks like a canary.
 *
 * @param {string} text the config text
 * @param {{label: string}} options
 * @returns {{app: string|null, processGroups: string[], memoryMb: number|null,
 *   vmBlockCount: number}}
 */
export function parseFlyTopologyConfig(text, { label } = {}) {
  const name = String(label ?? 'the Fly config');
  let app = null;
  const processGroups = [];
  let memoryMb = null;
  let memory = null;
  let vmBlockCount = 0;
  let table = null;
  let inVm = false;

  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const arrayTable = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrayTable) {
      const tableName = arrayTable[1];
      if (tableName === 'vm') {
        vmBlockCount += 1;
        inVm = true;
        table = 'vm';
        continue;
      }
      if (tableName === 'processes') {
        throw new Error(
          `${name} declares a [[processes]] table, which this producer does not read — the ` +
            'declared process groups would be unknown, and an app with unknown groups matches ' +
            'no Machine',
        );
      }
      table = tableName;
      inVm = false;
      continue;
    }

    const tableMatch = /^\[([^\]]+)\]$/.exec(line);
    if (tableMatch) {
      table = tableMatch[1];
      inVm = false;
      continue;
    }

    if (inVm) {
      const megabytes = /^memory_mb\s*=\s*(\d+)$/.exec(line);
      if (megabytes) {
        memoryMb = Number(megabytes[1]);
        continue;
      }
      const size = /^memory\s*=\s*'([^']+)'$/.exec(line);
      if (size) {
        memory = size[1];
        continue;
      }
      continue;
    }

    if (table === null) {
      const declared = /^app\s*=\s*'([^']+)'$/.exec(line);
      if (declared) app = declared[1];
      continue;
    }

    if (table === 'http_service') {
      const groups = /^processes\s*=\s*\[([^\]]*)\]$/.exec(line);
      if (groups) {
        for (const entry of groups[1].split(',')) {
          const group = entry.trim().replace(/^'/, '').replace(/'$/, '').trim();
          if (group) processGroups.push(group);
        }
      }
      continue;
    }
  }

  if (vmBlockCount > 1) {
    throw new Error(
      `${name} declares ${vmBlockCount} [[vm]] blocks — that is more than one Machine shape, ` +
        'and one declared memory cannot describe them all',
    );
  }

  let resolvedMemoryMb = null;
  if (memoryMb !== null && memory !== null) {
    const parsed = parseMemoryMb(memory);
    if (parsed !== memoryMb) {
      throw new Error(
        `${name} declares an inconsistent VM size: memory = '${memory}' is ${parsed} MB but ` +
          `memory_mb = ${memoryMb} — a size must not be stated twice with different values`,
      );
    }
    resolvedMemoryMb = memoryMb;
  } else if (memoryMb !== null) {
    resolvedMemoryMb = memoryMb;
  } else if (memory !== null) {
    resolvedMemoryMb = parseMemoryMb(memory);
  }

  return { app, processGroups, memoryMb: resolvedMemoryMb, vmBlockCount };
}

/**
 * Build the declared topology from the committed configuration.
 *
 * @param {{repoRoot?: string, environments?: string[]}} options
 * @returns {{schemaVersion: number, apps: object, sources: object[]}}
 * @throws {Error} when any committed config cannot be read, or disagrees
 *   with the environment manifest
 */
export function buildDeclaredTopology({
  repoRoot = repoRootDir(),
  environments = ['staging', 'production'],
} = {}) {
  const apps = {};
  const sources = [];

  /**
   * Record one app's declaration.
   *
   * @param {string} name
   * @param {{processGroups: string[], memoryMb: number|null}} parsed
   * @param {object} source
   */
  const claim = (name, parsed, source) => {
    if (Object.hasOwn(apps, name)) {
      throw new Error(
        `two committed sources declare the app "${name}" (${sources
          .map((entry) => entry.config ?? entry.shared)
          .join(', ')}) — the declared topology cannot say which one is the truth`,
      );
    }
    if (!parsed.processGroups.length) {
      throw new Error(
        `${source.config ?? source.shared} declares no process group, so no Machine of ` +
          `"${name}" could ever match the declared shape`,
      );
    }
    if (!Number.isFinite(parsed.memoryMb)) {
      throw new Error(
        `${source.config ?? source.shared} declares no VM memory, so the declared size of ` +
          `"${name}" is unknown`,
      );
    }
    apps[name] = {
      processGroups: parsed.processGroups.map((group) => ({
        name: group,
        memoryMb: parsed.memoryMb,
      })),
      source,
    };
    sources.push(source);
  };

  for (const environmentId of environments) {
    const facts = buildEnvironmentFacts(environmentId);
    const artefacts = facts.artefacts;
    const surfaces = [
      {
        role: 'platform',
        app: facts.platformApp,
        shared: artefacts.flyConfig.shared,
        overlay: artefacts.flyConfig.overlay || null,
      },
      {
        role: 'health-probe',
        app: facts.healthProbeApp,
        shared: artefacts.healthProbeFlyConfig.shared,
        overlay: artefacts.healthProbeFlyConfig.overlay || null,
      },
    ];

    for (const surface of surfaces) {
      const sharedPath = resolve(repoRoot, surface.shared);
      const overlayPath = surface.overlay ? resolve(repoRoot, surface.overlay) : null;
      // The renderer is the same one that produces the config Fly
      // deploys, so the declared shape is read off the EFFECTIVE config:
      // shared config, plus the environment overlay when there is one.
      // The environment is passed only when an overlay exists — the
      // renderer binds an overlay's app to the manifest, and there is no
      // overlay to bind in the default (staging) environment.
      let rendered;
      try {
        rendered = renderFlyConfig({
          sharedPath,
          overlayPath,
          environment: overlayPath ? environmentId : null,
          stampHeader: false,
        }).rendered;
      } catch (error) {
        throw new Error(
          `cannot read the committed Fly config ${surface.shared}${
            surface.overlay ? ` (with the ${environmentId} overlay)` : ''
          }: ${error.message} — a declared app that cannot be read is an app whose ` +
            'Machines look removable',
        );
      }
      const parsed = parseFlyTopologyConfig(rendered, { label: surface.shared });
      if (!parsed.app) {
        throw new Error(
          `${surface.shared} declares no app name, so the declared topology cannot say which ` +
            'app it describes',
        );
      }
      if (parsed.app !== surface.app) {
        throw new Error(
          `${surface.shared} declares app "${parsed.app}" but the ${environmentId} environment ` +
            `manifest declares "${surface.app}" — the committed config and the manifest disagree, ` +
            'so the declared topology is refused rather than guessed',
        );
      }
      claim(parsed.app, parsed, {
        kind: 'environment',
        environment: environmentId,
        role: surface.role,
        shared: surface.shared,
        overlay: surface.overlay,
      });
    }
  }

  for (const standalone of STANDALONE_FLY_CONFIGS) {
    const path = resolve(repoRoot, standalone.config);
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      throw new Error(
        `cannot read the committed Fly config ${standalone.config}: ${error.message} — a ` +
          'declared app that cannot be read is an app whose Machines look removable',
      );
    }
    const parsed = parseFlyTopologyConfig(text, { label: standalone.config });
    if (!parsed.app) {
      throw new Error(
        `${standalone.config} declares no app name, so the declared topology cannot say which ` +
          'app it describes',
      );
    }
    claim(parsed.app, parsed, {
      kind: 'standalone',
      config: standalone.config,
      note: standalone.note,
    });
  }

  return { schemaVersion: TOPOLOGY_SCHEMA_VERSION, apps, sources };
}

/**
 * CLI entry point.
 *
 * @param {string[]} [argv]
 * @returns {number} exit code
 */
export function main(argv = process.argv.slice(2)) {
  let environment = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') continue;
    if (arg === '--environment') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        console.error('::error::--environment requires a value');
        return 2;
      }
      environment = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--environment=')) {
      environment = arg.slice('--environment='.length);
      continue;
    }
    console.error(`::error::unknown argument: ${arg}`);
    return 2;
  }

  try {
    const topology = buildDeclaredTopology(
      environment ? { environments: [environment] } : {},
    );
    process.stdout.write(`${JSON.stringify(topology, null, 2)}\n`);
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main());
}
