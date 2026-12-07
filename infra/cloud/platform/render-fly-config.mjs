/**
 * render-fly-config.mjs — merge an environment OVERLAY onto a shared Fly
 * config, producing the effective config Fly actually consumes.
 *
 * WHY AN OVERLAY
 * --------------
 * The platform and the health probe share almost all of their topology:
 * the same image, the same supervisor, the same router, the same migration
 * chain, the same one-process-group shape. Only a handful of values are
 * environment-owned — the Fly app name, the CORS allow-lists, the probe
 * cadence. Duplicating `platform.fly.toml` for production would put the
 * topology in two files, and the topology is the part that must not drift.
 *
 * So the shared file stays the DEFAULT (staging), and each environment
 * owns a small overlay that contains ONLY environment-owned values:
 *
 *   infra/cloud/fly/platform.fly.toml                                  (shared, default)
 *   infra/cloud/fly/platform.production.overlay.toml                   (environment-owned)
 *   infra/cloud/fly/platform.staging.overlay.toml                      (environment-owned)
 *   -> infra/cloud/fly/build/platform.production.fly.toml              (effective)
 *
 * The overlay is deliberately narrow. An overlay may set the top-level
 * `app` key, keys inside the `[env]` table, the `[[vm]]` memory size and
 * the `[http_service]` Machine floor, and nothing else. That restriction
 * is enforced here rather than trusted, so an overlay can never smuggle in
 * a second source of truth for the topology (a second `[processes]` table,
 * a different build context, a different release command) and quietly fork
 * the platform.
 *
 * The `[env]` allow-list is KEY-level, not table-level: the overlay may
 * set only the environment-owned values (the platform environment id, the
 * three CORS allow-lists and the two probe cadences), and only those the
 * shared config already defines. A table-level allow-list would have let
 * an overlay set `NODE_ENV` or a new variable — the same class of fork
 * the table allow-list exists to prevent.
 *
 * The two numeric escape hatches are narrow on purpose. The VM SIZE
 * (`[[vm]]` memory) and the Machine FLOOR
 * (`[http_service].min_machines_running`) are the two values that are
 * genuinely per-environment: production carries a tested memory size and
 * an always-on floor, staging carries the shared size and a zero floor.
 * Both are ONE key (or one key pair), both must be a value the shared
 * config already owns, and both fail closed on a shape the renderer does
 * not recognise. Everything else about the machine — the CPU shape, the
 * process groups, the ports — stays in the shared file.
 *
 * The app name in the overlay is BOUND TO THE MANIFEST: when the
 * environment is known, the overlay's `app` must name the app that its
 * shared config renders. Without that binding an overlay edited to name
 * another app — or edited to omit the app entirely — renders
 * successfully and leaves the shared staging app in the output.
 *
 * The merge is LINE-ORIENTED, not parse-and-re-emit: every line of the
 * shared file that the overlay does not own is preserved byte for byte,
 * comments included. That keeps the shared file the single readable
 * description of the topology and keeps the diff between the shared file
 * and a rendered environment config to exactly the environment-owned lines.
 *
 * Usage:
 *   node infra/cloud/platform/render-fly-config.mjs \
 *     --shared infra/cloud/fly/platform.fly.toml \
 *     --overlay infra/cloud/fly/platform.production.overlay.toml \
 *     --out infra/cloud/fly/build/platform.production.fly.toml
 *
 * Exit codes:
 *   0 = rendered
 *   2 = usage error, unreadable input, or an overlay that carries keys
 *       this renderer is not allowed to set (fail closed — no partial
 *       render is written)
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getPlatformEnvironment } from './platform-environments.mjs';
import { expectedAppForSharedConfig } from './platform-environment-facts.mjs';

/**
 * Tables an overlay may contribute to.
 *
 * `[http_service]` is allowed for exactly one key: the Fly Machine floor
 * (`min_machines_running`). The floor is a COST POLICY that legitimately
 * differs per environment - staging is on-demand, production stays
 * always-on - so it cannot live in the shared config, but it also must
 * not become a second source of truth for the topology. One key, one
 * integer, one table: the narrowest surface that carries the policy.
 */
const ALLOWED_OVERLAY_TABLES = new Set(['env', 'http_service']);

/**
 * The `[http_service]` keys an overlay may set.
 *
 * Only the Machine floor. Every other `http_service` key - the internal
 * port, the force-HTTPS switch, the auto stop/start behaviour - is
 * topology owned by the shared config, and an overlay that could change
 * it would fork the app it is supposed to configure.
 */
const ALLOWED_OVERLAY_HTTP_SERVICE_KEYS = new Set(['min_machines_running']);

/** Top-level keys an overlay may set (outside any table). */
const ALLOWED_OVERLAY_KEYS = new Set(['app']);

/**
 * ARRAY tables an overlay may contribute to.
 *
 * `[[vm]]` is the one array table an overlay may own, and only its
 * memory keys. The VM SHAPE (cpu kind, cpu count) is shared topology: a
 * different cpu count is a different machine, not a different size, and
 * the shared config is where that belongs. The SIZE is the one VM value
 * that is genuinely environment-owned — staging inherits the shared
 * default, and production carries the size a sizing trial proved.
 */
const ALLOWED_OVERLAY_ARRAY_TABLES = new Set(['vm']);

/**
 * The keys an overlay's `[[vm]]` block may set.
 *
 * `memory` is the Fly size string ('512mb', '1gb') and `memory_mb` is
 * the same size in megabytes. Both state the same fact, so the renderer
 * requires them to agree when both are present, and keeps them in step
 * in the rendered config: a rendered config carrying `memory = '1gb'`
 * next to `memory_mb = 2048` would leave the effective size ambiguous.
 */
const ALLOWED_OVERLAY_VM_KEYS = new Set(['memory', 'memory_mb']);

/**
 * The `[env]` keys an overlay may set.
 *
 * These are the environment-owned values: the three CORS allow-lists, the
 * shared session-cookie domain, and the two probe cadences. Everything else in `[env]` belongs to the
 * shared topology (the router port, the status port, NODE_ENV, the
 * probe's own service name) and an overlay that could change it would
 * fork the app it is supposed to configure.
 */
const ALLOWED_OVERLAY_ENV_KEYS = new Set([
  'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS',
  'PLATFORM_TASKS_API_APPROVAL_SESSION_COOKIE_DOMAIN',
  'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS',
  'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
  'FLY_APP_PROBE_INTERVAL_SECONDS',
  'DB_PROBE_INTERVAL_SECONDS',
]);

/**
 * The environment id is special: it is a TOPIC value, not a topology
 * value, and it must be present in the shared platform config so the
 * supervisor can select the environment-owned router hostnames at
 * runtime. The production overlay replaces it with `production`; the
 * health-probe config does not use it.
 */
const PLATFORM_ENVIRONMENT_ID_KEY = 'PLATFORM_ENVIRONMENT_ID';

/**
 * Parse a single TOML assignment line into a SCALAR.
 *
 * Two shapes are accepted, because two kinds of value in this
 * repository are genuinely numeric: the `[[vm]]` memory size
 * (`memory_mb = 512`) and the Machine floor
 * (`min_machines_running = 0`). A quoted string is the shape every
 * other value uses. Anything else is a caller error rather than
 * something to guess at.
 *
 * The integer shape is CANONICAL decimal: a leading zero is rejected
 * rather than silently normalised ('007' must not become 7), so a
 * count written by hand is either exactly the count or an error.
 *
 * @param {string} line
 * @returns {{key: string, value: string|number, kind: 'string'|'integer'}|null}
 *   null when the line is not an assignment (blank, comment, table
 *   header, or an unsupported shape)
 */
function parseAssignment(line) {
  const string = /^([A-Za-z0-9_-]+)\s*=\s*'([^']*)'\s*$/.exec(line);
  if (string) return { key: string[1], value: string[2], kind: 'string' };
  const integer = /^([A-Za-z0-9_-]+)\s*=\s*(0|[1-9][0-9]*)\s*$/.exec(line);
  if (integer) return { key: integer[1], value: Number(integer[2]), kind: 'integer' };
  return null;
}

/**
 * Parse a Fly VM memory string into megabytes.
 *
 * Fly spells a machine size as a megabyte or gigabyte count ('512mb',
 * '1gb'). The two spellings of the same size must be comparable, or an
 * overlay could state `memory = '1gb'` and `memory_mb = 1024` and
 * nothing would notice that they agree.
 *
 * @param {string} memory
 * @returns {number} the size in megabytes
 * @throws {Error} when the string is not a Fly memory size
 */
export function parseMemoryMb(memory) {
  const match = /^(\d+)\s*(mb|gb)$/i.exec(String(memory).trim());
  if (!match) {
    throw new Error(
      `'${memory}' is not a Fly VM memory size — expected a megabyte or gigabyte count such as '512mb' or '1gb'`,
    );
  }
  const amount = Number(match[1]);
  return match[2].toLowerCase() === 'gb' ? amount * 1024 : amount;
}

/**
 * Format a size in megabytes as a Fly VM memory string.
 *
 * @param {number} memoryMb
 * @returns {string}
 * @throws {Error} when the size is not a positive whole number of MB
 */
export function formatMemoryMb(memoryMb) {
  if (!Number.isInteger(memoryMb) || memoryMb <= 0) {
    throw new Error(
      `${memoryMb} is not a Fly VM size — expected a positive whole number of megabytes`,
    );
  }
  return `${memoryMb}mb`;
}

/**
 * Resolve an overlay's `[[vm]]` block into one unambiguous size.
 *
 * @param {{memory: string|null, memoryMb: number|null}} vm
 * @returns {{memory: string, memoryMb: number}}
 * @throws {Error} when the block states no size, or states it twice with
 *   different values
 */
function resolveVmMemory(vm) {
  const { memory, memoryMb } = vm;
  if (memory === null && memoryMb === null) {
    throw new Error(
      'the [[vm]] block must set `memory` or `memory_mb` — a VM table with no size changes nothing',
    );
  }
  if (memory !== null && memoryMb !== null) {
    const parsed = parseMemoryMb(memory);
    if (parsed !== memoryMb) {
      throw new Error(
        `the [[vm]] block is inconsistent: memory = '${memory}' is ${parsed} MB but ` +
          `memory_mb = ${memoryMb} — a size must not be stated twice with different values`,
      );
    }
    return { memory, memoryMb: parsed };
  }
  if (memory !== null) return { memory, memoryMb: parseMemoryMb(memory) };
  return { memory: formatMemoryMb(memoryMb), memoryMb };
}

/**
 * Parse an overlay file into the environment-owned values it may set.
 *
 * @param {string} text
 * @returns {{app: string|null, env: Record<string, string>, vm: object|null,
 *   httpService: Record<string, number>}}
 * @throws {Error} when the overlay contains a key or table this renderer
 *   is not allowed to set
 */
export function parseOverlay(text) {
  const overlay = { app: null, env: {}, vm: null, httpService: {} };
  let table = null;
  let vmBlock = false;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const arrayTableMatch = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrayTableMatch) {
      const name = arrayTableMatch[1];
      if (!ALLOWED_OVERLAY_ARRAY_TABLES.has(name)) {
        throw new Error(
          `overlay may not define the [[${name}]] table — only ${[...ALLOWED_OVERLAY_ARRAY_TABLES]
            .map((t) => `[[${t}]]`)
            .join(' and ')} may be overridden; the topology is owned by the shared config`,
        );
      }
      if (overlay.vm !== null) {
        throw new Error(
          'overlay may not declare more than one [[vm]] table — the VM size is one decision, ' +
            'and a second table would leave the effective size ambiguous',
        );
      }
      overlay.vm = { memory: null, memoryMb: null };
      table = null;
      vmBlock = true;
      continue;
    }

    const tableMatch = /^\[([^\]]+)\]$/.exec(line);
    if (tableMatch) {
      const name = tableMatch[1];
      if (!ALLOWED_OVERLAY_TABLES.has(name)) {
        throw new Error(
          `overlay may not define the [${name}] table — only ${[...ALLOWED_OVERLAY_TABLES]
            .map((t) => `[${t}]`)
            .join(' and ')} may be overridden; the topology is owned by the shared config`,
        );
      }
      table = name;
      vmBlock = false;
      continue;
    }

    if (vmBlock) {
      const scalar = parseAssignment(line);
      if (!scalar) {
        throw new Error(
          `overlay contains an unsupported line: ${rawLine.trim()} — the [[vm]] block may set ` +
            'only `memory` and `memory_mb`',
        );
      }
      if (!ALLOWED_OVERLAY_VM_KEYS.has(scalar.key)) {
        throw new Error(
          `overlay may not set the [[vm]] key \`${scalar.key}\` — an overlay may set only ` +
            `${[...ALLOWED_OVERLAY_VM_KEYS]
              .map((k) => `\`${k}\``)
              .join(' and ')}; the CPU shape, the process groups and the rest of the VM ` +
            'topology belong to the shared config',
        );
      }
      if (scalar.key === 'memory') {
        if (scalar.kind !== 'string') {
          throw new Error(
            "the [[vm]] `memory` value must be a quoted Fly size string, e.g. '512mb'",
          );
        }
        overlay.vm.memory = scalar.value;
      } else {
        if (scalar.kind !== 'integer') {
          throw new Error('the [[vm]] `memory_mb` value must be a whole number of megabytes');
        }
        overlay.vm.memoryMb = scalar.value;
      }
      continue;
    }

    const assignment = parseAssignment(line);
    if (!assignment) {
      throw new Error(
        `overlay contains an unsupported line: ${rawLine.trim()} — only ` +
          "top-level `app`, single-quoted [env] values, a [[vm]] memory and a " +
          'bare integer `min_machines_running` are supported',
      );
    }

    if (table === null) {
      if (!ALLOWED_OVERLAY_KEYS.has(assignment.key)) {
        throw new Error(
          `overlay may not set the top-level key \`${assignment.key}\` — only ` +
            `${[...ALLOWED_OVERLAY_KEYS].map((k) => `\`${k}\``).join(' and ')} may be overridden`,
        );
      }
      if (assignment.kind === 'integer') {
        throw new Error(
          `overlay may not set the top-level key \`${assignment.key}\` to a number — ` +
            'the app name is a string',
        );
      }
      if (overlay.app !== null) {
        throw new Error(
          'overlay sets the top-level key `app` more than once — an overlay may set it once',
        );
      }
      overlay.app = assignment.value;
      continue;
    }

    if (table === 'env') {
      if (assignment.kind === 'integer') {
        throw new Error(
          `overlay may not set the [env] key \`${assignment.key}\` to a number — ` +
            'every [env] value is a quoted string',
        );
      }
      if (
        assignment.key !== PLATFORM_ENVIRONMENT_ID_KEY &&
        !ALLOWED_OVERLAY_ENV_KEYS.has(assignment.key)
      ) {
        throw new Error(
          `overlay may not set the [env] key \`${assignment.key}\` — an overlay may set only ` +
            `${[...ALLOWED_OVERLAY_ENV_KEYS, PLATFORM_ENVIRONMENT_ID_KEY]
              .map((k) => `\`${k}\``)
              .join(', ')}; every other [env] value belongs to the shared config`,
        );
      }
      if (Object.hasOwn(overlay.env, assignment.key)) {
        throw new Error(
          `overlay sets the [env] key \`${assignment.key}\` more than once — ` +
            'an overlay may set each key once',
        );
      }
      overlay.env[assignment.key] = assignment.value;
      continue;
    }

    // [http_service]: the Machine floor only.
    if (!ALLOWED_OVERLAY_HTTP_SERVICE_KEYS.has(assignment.key)) {
      throw new Error(
        `overlay may not set the [http_service] key \`${assignment.key}\` — an overlay may set only ` +
          `${[...ALLOWED_OVERLAY_HTTP_SERVICE_KEYS]
            .map((k) => `\`${k}\``)
            .join(', ')}; every other [http_service] value belongs to the shared config`,
      );
    }
    if (assignment.kind !== 'integer') {
      throw new Error(
        `overlay may not set the [http_service] key \`${assignment.key}\` to a string — ` +
          'the Machine floor is a count and must be a bare integer',
      );
    }
    if (Object.hasOwn(overlay.httpService, assignment.key)) {
      throw new Error(
        `overlay sets the [http_service] key \`${assignment.key}\` more than once — ` +
          'an overlay may set each key once',
      );
    }
    overlay.httpService[assignment.key] = assignment.value;
  }

  if (overlay.vm !== null) overlay.vm = resolveVmMemory(overlay.vm);

  return overlay;
}

/**
 * Merge an overlay onto shared Fly config text.
 *
 * @param {string} sharedText
 * @param {{app: string|null, env: Record<string, string>}} overlay
 * @returns {string} the effective config text
 */
export function mergeFlyConfig(sharedText, overlay) {
  const lines = sharedText.split('\n');
  const out = [];
  let table = null;
  let seenApp = false;
  let vmMemoryLines = 0;
  const emittedEnvKeys = new Set();
  const emittedHttpServiceKeys = new Set();

  // The [http_service] keys the SHARED config defines. An overlay may
  // only set a key the shared config already owns: an overlay value for
  // a key the shared config does not define would silently ADD a value
  // to the rendered app.
  const sharedHttpServiceKeys = new Set();
  {
    let sharedTable = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const tableMatch = /^\[([^\]]+)\]$/.exec(line);
      if (tableMatch) {
        sharedTable = tableMatch[1];
        continue;
      }
      if (sharedTable !== 'http_service' || !line || line.startsWith('#')) continue;
      const assignment = parseAssignment(line);
      if (assignment) sharedHttpServiceKeys.add(assignment.key);
    }
  }

  for (const key of Object.keys(overlay.httpService ?? {})) {
    if (!sharedHttpServiceKeys.has(key)) {
      throw new Error(
        `overlay sets the [http_service] key \`${key}\`, which the shared config does not define — ` +
          'an overlay may only override a value the shared config already owns',
      );
    }
  }

  // Locate the shared `[[vm]]` block. An overlay may override the VM
  // MEMORY, but only in a block that exists and is unambiguous: a shared
  // config with two `[[vm]]` tables has two machines, and one overlay
  // value cannot say which one it means.
  const vmOverride = overlay.vm ?? null;
  const vmHeaderIndexes = [];
  lines.forEach((line, index) => {
    if (/^\s*\[\[vm\]\]\s*$/.test(line)) vmHeaderIndexes.push(index);
  });
  if (vmOverride) {
    if (vmHeaderIndexes.length === 0) {
      throw new Error(
        'the shared Fly config has no [[vm]] block, so its VM memory cannot be overridden',
      );
    }
    if (vmHeaderIndexes.length > 1) {
      throw new Error(
        `the shared Fly config declares ${vmHeaderIndexes.length} [[vm]] blocks — exactly one ` +
          'is required to override the VM memory',
      );
    }
  }
  const vmStart = vmHeaderIndexes.length === 1 ? vmHeaderIndexes[0] : -1;
  let vmEnd = lines.length;
  if (vmStart !== -1) {
    for (let index = vmStart + 1; index < lines.length; index += 1) {
      if (/^\s*\[/.test(lines[index])) {
        vmEnd = index;
        break;
      }
    }
  }

  // The env keys the SHARED config defines. An overlay may only set a
  // key the shared config already owns: an overlay value for a key the
  // shared config does not define would silently ADD an env var to the
  // rendered app — a new name the supervisor never reads, or worse, one
  // it does.
  const sharedEnvKeys = new Set();
  {
    let sharedTable = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const tableMatch = /^\[([^\]]+)\]$/.exec(line);
      if (tableMatch) {
        sharedTable = tableMatch[1];
        continue;
      }
      if (sharedTable !== 'env' || !line || line.startsWith('#')) continue;
      const assignment = parseAssignment(line);
      if (assignment) sharedEnvKeys.add(assignment.key);
    }
  }

  for (const key of Object.keys(overlay.env)) {
    if (!sharedEnvKeys.has(key)) {
      throw new Error(
        `overlay sets the [env] key \`${key}\`, which the shared config does not define — ` +
          'an overlay may only override a value the shared config already owns',
      );
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();

    // Inside the shared [[vm]] block the ONLY thing an overlay may
    // rewrite is the memory, and it rewrites BOTH spellings of it when
    // the shared config carries both — a rendered config that kept
    // `memory_mb = 2048` next to `memory = '1gb'` would leave the
    // effective size ambiguous.
    if (vmOverride && index > vmStart && index < vmEnd) {
      const memoryMatch = /^(\s*)memory\s*=/.exec(line);
      if (memoryMatch) {
        out.push(`${memoryMatch[1]}memory = '${vmOverride.memory}'`);
        vmMemoryLines += 1;
        continue;
      }
      const memoryMbMatch = /^(\s*)memory_mb\s*=/.exec(line);
      if (memoryMbMatch) {
        out.push(`${memoryMbMatch[1]}memory_mb = ${vmOverride.memoryMb}`);
        vmMemoryLines += 1;
        continue;
      }
    }

    const tableMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (tableMatch) {
      // Leaving the [env] table: any overlay env key that the shared file
      // did not already define is appended here, so the rendered config
      // always carries every environment-owned value.
      if (table === 'env') {
        for (const [key, value] of Object.entries(overlay.env)) {
          if (emittedEnvKeys.has(key)) continue;
          out.push(`  ${key} = '${value}'`);
          emittedEnvKeys.add(key);
        }
      }
      table = tableMatch[1];
      out.push(line);
      continue;
    }

    const assignment = trimmed && !trimmed.startsWith('#') ? parseAssignment(trimmed) : null;

    if (assignment && table === null && assignment.key === 'app') {
      seenApp = true;
      out.push(overlay.app === null ? line : `app = '${overlay.app}'`);
      continue;
    }

    if (
      assignment &&
      table === 'http_service' &&
      Object.hasOwn(overlay.httpService ?? {}, assignment.key)
    ) {
      // Keep the shared file's indentation so the rendered config reads
      // like the file it came from rather than a machine rewrite. The
      // value is a COUNT, so it renders bare - a quoted '0' is not a
      // valid Fly Machine floor.
      const indent = line.slice(0, line.length - line.trimStart().length);
      out.push(`${indent}${assignment.key} = ${overlay.httpService[assignment.key]}`);
      emittedHttpServiceKeys.add(assignment.key);
      continue;
    }

    if (assignment && table === 'env' && Object.hasOwn(overlay.env, assignment.key)) {
      // Keep the shared file's indentation so the rendered config reads
      // like the file it came from rather than a machine rewrite.
      const indent = line.slice(0, line.length - line.trimStart().length);
      out.push(`${indent}${assignment.key} = '${overlay.env[assignment.key]}'`);
      emittedEnvKeys.add(assignment.key);
      continue;
    }

    out.push(line);
  }

  // The shared file ends with [env] as the last table: the appended keys
  // above only fire when a later table header follows. Close that gap.
  if (table === 'env') {
    for (const [key, value] of Object.entries(overlay.env)) {
      if (emittedEnvKeys.has(key)) continue;
      out.push(`  ${key} = '${value}'`);
      emittedEnvKeys.add(key);
    }
  }

  if (vmOverride && vmMemoryLines === 0) {
    throw new Error(
      "the shared Fly config's [[vm]] block declares no memory — there is no VM memory to override",
    );
  }

  if (overlay.app !== null && !seenApp) {
    throw new Error('the shared Fly config has no top-level `app` key to override');
  }

  return out.join('\n');
}

/**
 * Build the provenance header stamped onto a rendered config.
 *
 * The shared file's own comment block is written for the default
 * (staging) environment, so a rendered production config would otherwise
 * open with a staging-titled header. The header states where the file
 * came from and which environment it was rendered for, so the inherited
 * comments are read as shared-topology notes rather than as facts about
 * this app.
 *
 * @param {{sharedPath: string, overlayPath?: string|null, environment?: string}} options
 * @returns {string}
 */
export function renderHeader({ sharedPath, overlayPath = null, environment = null }) {
  const lines = [
    '# GENERATED FILE — do not edit by hand.',
    '#',
    '# Rendered by infra/cloud/platform/render-fly-config.mjs.',
    `#   shared file:  ${sharedPath}`,
  ];
  if (overlayPath) lines.push(`#   overlay file: ${overlayPath}`);
  if (environment) lines.push(`#   environment:  ${environment}`);
  lines.push(
    '#',
    '# The shared file owns the topology; the overlay owns the environment-owned',
    '# values. Edit those two sources and re-render — an edit made here is lost',
    '# on the next render.',
    '#',
  );
  return lines.join('\n');
}

/**
 * Bind an overlay's app name to the environment manifest.
 *
 * The overlay's `app` is what Fly deploys to. An overlay edited to name
 * another environment's app renders successfully and then deploys
 * production to staging, so the renderer refuses an app name that is not
 * the one the shared config renders.
 *
 * The expected app is derived from the SHARED CONFIG: the platform shared
 * config renders the platform app, and the probe's shared config renders
 * the probe app. Accepting "any app of this environment" would leave a
 * hole — a probe overlay naming the platform app renders cleanly, and the
 * rendered config then says the probe deploys to the platform app.
 *
 * @param {string|null} app
 * @param {string} environmentId
 * @param {string} sharedPath
 */
export function assertOverlayAppMatchesEnvironment(app, environmentId, sharedPath) {
  if (app === null) {
    throw new Error(
      `the ${environmentId} render does not carry an overlay app name — the target app ` +
        'cannot be bound to the environment manifest',
    );
  }
  let environment;
  try {
    environment = getPlatformEnvironment(environmentId);
  } catch (error) {
    throw new Error(`unknown environment "${environmentId}" (${error.message})`);
  }
  const expected = expectedAppForSharedConfig(environmentId, sharedPath);
  if (expected === null) {
    throw new Error(
      `cannot tell which app the shared config "${sharedPath}" renders — it is not a known ` +
        `${environmentId} artefact, so the overlay's app cannot be bound to the manifest`,
    );
  }
  if (app !== expected) {
    const role = expected === environment.platformApp ? 'platform' : 'health-probe';
    throw new Error(
      `overlay names app "${app}", but the shared config it merges onto renders the ` +
        `${environmentId} ${role} app "${expected}" — the two must be the same app`,
    );
  }
}

/**
 * Bind the overlay's environment id to the requested environment.
 *
 * The router renders its hostnames from the environment manifest at
 * runtime. If the overlay selects a different environment, the app can
 * carry the production app name while serving the staging hostnames (or
 * the reverse), so the two values must agree.
 *
 * @param {string|null} environmentId
 * @param {string} requestedEnvironmentId
 */
export function assertOverlayEnvironmentMatchesEnvironment(
  environmentId,
  requestedEnvironmentId,
) {
  if (environmentId === null) {
    throw new Error(
      `the ${requestedEnvironmentId} render does not carry PLATFORM_ENVIRONMENT_ID — ` +
        'the router cannot be bound to the environment manifest',
    );
  }
  if (environmentId !== requestedEnvironmentId) {
    throw new Error(
      `overlay selects PLATFORM_ENVIRONMENT_ID "${environmentId}", but the render is for ` +
        `"${requestedEnvironmentId}"`,
    );
  }
}

/**
 * Render the effective Fly config for one environment.
 *
 * The overlay may be supplied as a FILE (`overlayPath`) or as TEXT
 * (`overlayText`). The text form exists for the sizing trial: a
 * candidate config is the COMMITTED production overlay plus a `[[vm]]`
 * memory block, and rendering it from text means the candidate is
 * derived from the committed overlay rather than from a hand-written
 * copy of it. When both are given, `overlayText` carries the content
 * and `overlayPath` names the source in the provenance header, so the
 * candidate and the committed render carry byte-identical headers and
 * the difference between them is exactly the memory.
 *
 * @param {{sharedPath: string, overlayPath?: string|null, overlayText?: string|null,
 *   outPath?: string|null, environment?: string|null, stampHeader?: boolean}} options
 * @returns {{rendered: string, outPath: string|null}}
 */
export function renderFlyConfig({
  sharedPath,
  overlayPath = null,
  overlayText = null,
  outPath = null,
  environment = null,
  stampHeader = true,
}) {
  const sharedText = readFileSync(resolve(sharedPath), 'utf8');
  const overlay =
    overlayText !== null && overlayText !== undefined
      ? parseOverlay(overlayText)
      : overlayPath
        ? parseOverlay(readFileSync(resolve(overlayPath), 'utf8'))
        : { app: null, env: {}, vm: null, httpService: {} };

  if (environment) {
    assertOverlayAppMatchesEnvironment(overlay.app, environment, sharedPath);

    // The environment id binds the platform router to the environment
    // manifest at runtime. It belongs only to the platform config: the
    // health probe has no nginx router and no such environment variable.
    const expectedApp = expectedAppForSharedConfig(environment, sharedPath);
    const platformApp = getPlatformEnvironment(environment).platformApp;
    if (expectedApp === platformApp) {
      assertOverlayEnvironmentMatchesEnvironment(
        overlay.env[PLATFORM_ENVIRONMENT_ID_KEY] ?? null,
        environment,
      );
    }
  }

  const merged = mergeFlyConfig(sharedText, overlay);
  const rendered = stampHeader
    ? `${renderHeader({ sharedPath, overlayPath, environment })}${merged}`
    : merged;

  if (outPath) {
    const target = resolve(outPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, rendered, 'utf8');
  }

  return { rendered, outPath: outPath ? resolve(outPath) : null };
}

/**
 * Parse `--flag value` style arguments.
 *
 * @param {string[]} argv
 * @returns {{shared?: string, overlay?: string|null, out?: string|null,
 *   environment?: string|null}}
 */
function parseArgs(argv) {
  const args = { shared: undefined, overlay: null, out: null, environment: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (
      flag === '--shared' ||
      flag === '--overlay' ||
      flag === '--out' ||
      flag === '--environment'
    ) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${flag} requires a value`);
      }
      if (flag === '--shared') args.shared = value;
      else if (flag === '--overlay') args.overlay = value;
      else if (flag === '--out') args.out = value;
      else args.environment = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${flag}`);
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
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 2;
  }

  if (!args.shared) {
    console.error('::error::--shared <path> is required');
    return 2;
  }

  try {
    const { rendered, outPath } = renderFlyConfig({
      sharedPath: args.shared,
      overlayPath: args.overlay,
      outPath: args.out,
      environment: args.environment,
    });
    if (outPath) console.error(`rendered ${outPath}`);
    else process.stdout.write(rendered);
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main());
}
