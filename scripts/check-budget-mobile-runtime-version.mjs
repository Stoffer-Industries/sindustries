#!/usr/bin/env node
// Guard: Budget Mobile must not use an SDK-derived runtime version, and the
// runtime version must not outlive the native module set it was pinned for.
//
// Why this exists: expo-updates serves an OTA bundle to an installed binary
// when the update's runtimeVersion equals the binary's runtimeVersion and the
// channel matches. With the sdkVersion policy every build of the same Expo SDK
// shares ONE runtime version, so a brand new binary silently replaces its
// embedded bundle with whatever OTA was published last for that runtime - even
// one built before the native dependencies existed. That is the 2026-12-06
// Budget Mobile start-up crash: TestFlight build 4 (with the Clerk native
// modules) replaced its own bundle at launch with an 18-day-old pre-Clerk
// bundle published for the same runtime version.
//
// The invariant: expo.runtimeVersion is an explicit string chosen by a human
// and never SDK-derived (exposdk:*). Bump it whenever a native dependency
// changes - a new native module must never be served to a binary that lacks
// it.
//
// The second half of that rule used to be prose only: nothing compared the
// native module pins against the runtime version, so a native dependency could
// change with the runtime version left alone and the check stayed green. The
// rule now has a record next to the thing it governs -
// apps/budget-mobile/runtime-native-modules.json names the native module set
// that this runtime version was pinned for - and this check compares the app's
// current native pins against that record, so a native change without a
// runtime bump fails the build instead of shipping.
//
// The set covers the WHOLE native surface, not only the Expo half: the app's
// binary links the React Native runtime and its react-native-* modules as
// well, and a change to any of them is a native change that needs a new
// binary.
//
// The comparison is against the RESOLVED versions, not the declared ranges.
// A range ("~15.0.9") is a promise about what npm may install; the lockfile
// is what npm did install. A lockfile-only update moves expo-crypto from
// 15.0.9 to 15.0.10 while the declared range still satisfies it, so the
// binary's native module set changes with the runtime version left alone and
// a range-only comparison stays green. The record therefore captures both
// halves of the native build input: the declared range (the intent) and the
// resolved version (the artefact). The resolved version is the exact native
// build input - each Expo module's podspec version tracks its npm version, so
// the resolved npm version IS the native version that gets compiled in.
//
// The value lives in app.json; the native module record lives beside it; the
// resolved versions live in package-lock.json; the rule lives here.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_CONFIG_PATH = join(HERE, '..', 'apps', 'budget-mobile', 'app.json');
export const APP_PACKAGE_PATH = join(HERE, '..', 'apps', 'budget-mobile', 'package.json');
export const NATIVE_MODULE_RECORD_PATH = join(
  HERE,
  '..',
  'apps',
  'budget-mobile',
  'runtime-native-modules.json',
);
export const LOCKFILE_PATH = join(HERE, '..', 'package-lock.json');
// The lockfile path of the app workspace, relative to the lockfile root. npm
// resolves a workspace dependency from the workspace directory upwards, so
// this is what decides which copy of a package the app actually gets.
export const APP_WORKSPACE_PATH = 'apps/budget-mobile';

export function evaluateRuntimeVersion(config) {
  const errors = [];
  const raw = config && config.expo ? config.expo.runtimeVersion : undefined;
  if (typeof raw !== 'string') {
    errors.push(
      'expo.runtimeVersion must be an explicit string, got ' +
        JSON.stringify(raw) +
        '. An SDK-derived policy ("policy": "sdkVersion") makes every build of the same SDK share one OTA runtime.',
    );
    return { ok: false, runtimeVersion: null, errors };
  }
  const value = raw.trim();
  if (value === '') errors.push('expo.runtimeVersion must not be empty.');
  if (/^exposdk:/i.test(value)) {
    errors.push(
      'expo.runtimeVersion must not be SDK-derived ("' +
        value +
        '"), because every build of that SDK then shares one OTA runtime.',
    );
  }
  return { ok: errors.length === 0, runtimeVersion: value, errors };
}

export function collectNativeModuleNames(dependencies, plugins) {
  const deps = dependencies && typeof dependencies === 'object' ? dependencies : {};
  const names = new Set();
  for (const name of Object.keys(deps)) {
    if (name === 'expo' || name.startsWith('expo-')) names.add(name);
    // The React Native native surface. The app's native surface is not only
    // the Expo modules: `react-native` itself and every `react-native-*`
    // module compile native code into the binary, so their resolved versions
    // are native build inputs too. A lockfile-only drift of one of them (for
    // example react-native-safe-area-context, whose range ~5.6.0 already
    // resolves to 5.6.2) moves the binary's native code with every declared
    // range untouched - the same drift the Expo half of the set would catch.
    if (name === 'react-native' || name.startsWith('react-native-')) names.add(name);
  }
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    const name = Array.isArray(plugin) ? plugin[0] : plugin;
    if (typeof name === 'string' && name !== '' && Object.prototype.hasOwnProperty.call(deps, name)) {
      names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * The packages that make up the app's NATIVE module set.
 *
 * The set is derived, not hand-listed, so it cannot rot:
 *   - `expo` and every `expo-*` direct dependency (the Expo native modules),
 *   - `react-native` and every `react-native-*` direct dependency (the React
 *     Native native surface - the RN runtime and the RN modules that compile
 *     native code into the binary),
 *   - every package named in the app's `expo.plugins` list (a config plugin
 *     IS the native-module integration surface - this is how @clerk/expo, which
 *     is not an `expo-*` package, is covered).
 *
 * The set is deliberately a SUPERSET: some of these packages ship no native
 * code of their own (expo-status-bar is one). A superset can only demand an
 * extra runtime bump, never allow a missed one, and a missing native module
 * in a served OTA bundle is a launch crash.
 *
 * @param {Record<string, string>|undefined} dependencies
 *   The app's direct dependencies (package.json `dependencies`).
 * @param {unknown[]} plugins
 *   The app's `expo.plugins` list; entries are a package name or [name, config].
 * @returns {Record<string, string>} package name -> declared version range
 */
export function collectNativeModules(dependencies, plugins) {
  const deps = dependencies && typeof dependencies === 'object' ? dependencies : {};
  const modules = {};
  for (const name of collectNativeModuleNames(dependencies, plugins)) modules[name] = deps[name];
  return modules;
}

/**
 * Resolve the version npm ACTUALLY installs for each native module.
 *
 * The lockfile is the source of truth for the native build input: it is what
 * `npm ci` installs, and it is what the cloud build installs (node_modules is
 * gitignored, so the archive carries the lockfile, not a node_modules tree).
 *
 * Resolution follows npm's own rule for a workspace dependency: look in the
 * workspace's own node_modules first, then walk up towards the lockfile root.
 * A package hoisted to the root is only used when the workspace has no copy
 * of its own - so a workspace-scoped install wins over a root one, exactly as
 * it does at install time.
 *
 * @param {object} lockfile
 *   The parsed package-lock.json.
 * @param {string[]} names
 *   Package names to resolve.
 * @param {string} workspacePath
 *   The workspace's path in the lockfile (e.g. "apps/budget-mobile").
 * @returns {{versions: Record<string, string>, unresolved: string[]}}
 */
export function resolveLockedVersions(lockfile, names, workspacePath = APP_WORKSPACE_PATH) {
  const packages =
    lockfile && typeof lockfile.packages === 'object' && lockfile.packages ? lockfile.packages : {};
  const segments =
    typeof workspacePath === 'string' && workspacePath !== ''
      ? workspacePath.split('/').filter(Boolean)
      : [];
  const versions = {};
  const unresolved = [];
  for (const name of Array.isArray(names) ? names : []) {
    let version = null;
    for (let depth = segments.length; depth >= 0; depth -= 1) {
      const dir = segments.slice(0, depth).concat('node_modules').join('/');
      const entry = packages[dir + '/' + name];
      if (entry && typeof entry.version === 'string') {
        version = entry.version;
        break;
      }
    }
    if (version === null) unresolved.push(name);
    else versions[name] = version;
  }
  return { versions, unresolved };
}

/**
 * Read one native module entry out of the record.
 *
 * A record entry captures BOTH halves of the native build input: the
 * declared range (the intent) and the resolved version (the artefact).
 *
 * @param {unknown} entry
 * @returns {{range: string|null, version: string|null, shaped: boolean}}
 */
export function readRecordEntry(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    return {
      range: typeof entry.range === 'string' ? entry.range : null,
      version: typeof entry.version === 'string' ? entry.version : null,
      shaped: true,
    };
  }
  return { range: typeof entry === 'string' ? entry : null, version: null, shaped: false };
}

/**
 * Compare the app's CURRENT native module set against the recorded set.
 *
 * Three comparisons, because the native build input has three parts:
 *   - the SET of native modules (a module added or removed changes the
 *     binary's native surface),
 *   - the DECLARED RANGE (the intent - a widened range is a promise that a
 *     future install may move the native module),
 *   - the RESOLVED VERSION (the artefact - what npm installed and what the
 *     cloud build compiles in). This is the comparison that catches a
 *     lockfile-only drift that leaves every declared range untouched.
 *
 * @param {{config: object, record: object, dependencies: object, plugins: unknown[], lockedVersions?: Record<string, string>, workspacePath?: string}} input
 * @returns {{ok: boolean, errors: string[], nativeModules: object, recordedNativeModules: object, lockedVersions: object}}
 */
export function evaluateNativeModuleRecord({
  config,
  record,
  dependencies,
  plugins,
  lockedVersions = {},
}) {
  const errors = [];
  const runtimeVersion =
    config && config.expo && typeof config.expo.runtimeVersion === 'string'
      ? config.expo.runtimeVersion.trim()
      : null;
  const current = collectNativeModules(dependencies, plugins);
  const recorded =
    record && typeof record.nativeModules === 'object' && record.nativeModules
      ? record.nativeModules
      : {};

  const recordedVersion =
    record && typeof record.runtimeVersion === 'string' ? record.runtimeVersion.trim() : null;
  if (recordedVersion === null) {
    errors.push(
      'the native module record must name the runtime version it was pinned for ("runtimeVersion"), got ' +
        JSON.stringify(record && record.runtimeVersion) +
        '.',
    );
  } else if (recordedVersion !== runtimeVersion) {
    errors.push(
      'the native module record names runtime version "' +
        recordedVersion +
        '" but app.json names "' +
        runtimeVersion +
        '". The record and the app config describe different builds, so the record cannot prove anything. Update both in the same change.',
    );
  }

  const added = [];
  const removed = [];
  const changed = [];
  const rangeChanged = [];
  const unresolved = [];
  for (const name of Object.keys(current)) {
    if (!Object.prototype.hasOwnProperty.call(recorded, name)) {
      added.push(name + ' (' + describeModule(current[name], lockedVersions[name]) + ')');
      continue;
    }
    const entry = readRecordEntry(recorded[name]);
    if (!entry.shaped || entry.range === null || entry.version === null) {
      errors.push(
        'the native module record entry for "' +
          name +
          '" must record both the declared range and the resolved version ({"range": "...", "version": "..."}), got ' +
          JSON.stringify(recorded[name]) +
          '. A range alone cannot prove what the binary was built from.',
      );
      continue;
    }
    if (entry.range !== current[name]) {
      rangeChanged.push(name + ' (' + entry.range + ' -> ' + current[name] + ')');
    }
    const locked = lockedVersions[name];
    if (locked === undefined) {
      unresolved.push(name);
    } else if (entry.version !== locked) {
      changed.push(name + ' (' + entry.version + ' -> ' + locked + ')');
    }
  }
  for (const name of Object.keys(recorded)) {
    if (!Object.prototype.hasOwnProperty.call(current, name)) {
      removed.push(name + ' (' + describeModule(recorded[name], lockedVersions[name]) + ')');
    }
  }
  if (added.length || removed.length || changed.length) {
    const parts = [];
    if (added.length) parts.push('added ' + added.join(', '));
    if (removed.length) parts.push('removed ' + removed.join(', '));
    if (changed.length) parts.push('changed ' + changed.join(', '));
    errors.push(
      'the native module set changed since runtime version "' +
        (recordedVersion || 'unknown') +
        '" was recorded (' +
        parts.join('; ') +
        '). A native module change needs a NEW BINARY: bump expo.runtimeVersion and update the native module record in the same change, or an old binary will be served an OTA bundle built against native modules it does not have.',
    );
  }
  if (rangeChanged.length) {
    errors.push(
      'the declared range of a native module changed since the record was written (' +
        rangeChanged.join(', ') +
        '). A changed range is a new promise about what npm may install for a native module; update the native module record in the same change.',
    );
  }
  if (unresolved.length) {
    errors.push(
      'the lockfile does not resolve ' +
        unresolved.join(', ') +
        ' for ' +
        APP_WORKSPACE_PATH +
        '. The resolved version is the native build input, so it cannot be skipped.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    nativeModules: current,
    recordedNativeModules: recorded,
    lockedVersions,
  };
}

function describeModule(value, lockedVersion) {
  if (lockedVersion) return lockedVersion;
  if (value && typeof value === 'object' && typeof value.version === 'string') return value.version;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function checkAppConfig(filePath, options = {}) {
  let config;
  try {
    config = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return { ok: false, runtimeVersion: null, errors: ['cannot read ' + filePath + ': ' + error.message] };
  }
  const version = evaluateRuntimeVersion(config);
  const errors = [...version.errors];

  const recordPath = options.recordPath || NATIVE_MODULE_RECORD_PATH;
  const packagePath = options.packagePath || APP_PACKAGE_PATH;
  const lockPath = options.lockPath || LOCKFILE_PATH;
  const workspacePath = options.workspacePath || APP_WORKSPACE_PATH;
  let record = null;
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8'));
  } catch (error) {
    errors.push('cannot read the native module record ' + recordPath + ': ' + error.message);
    return { ok: false, runtimeVersion: version.runtimeVersion, errors };
  }
  let dependencies = {};
  let plugins = [];
  try {
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
    dependencies = pkg.dependencies || {};
    plugins = (config && config.expo && config.expo.plugins) || [];
  } catch (error) {
    errors.push('cannot read ' + packagePath + ': ' + error.message);
    return { ok: false, runtimeVersion: version.runtimeVersion, errors };
  }

  let lockedVersions = {};
  try {
    const lockfile = JSON.parse(readFileSync(lockPath, 'utf8'));
    const resolved = resolveLockedVersions(
      lockfile,
      collectNativeModuleNames(dependencies, plugins),
      workspacePath,
    );
    lockedVersions = resolved.versions;
  } catch (error) {
    errors.push(
      'cannot read the lockfile ' +
        lockPath +
        ': ' +
        error.message +
        '. The resolved native module versions are the native build input, so they cannot be skipped.',
    );
  }

  const recordResult = evaluateNativeModuleRecord({
    config,
    record,
    dependencies,
    plugins,
    lockedVersions,
  });
  errors.push(...recordResult.errors);

  return {
    ok: errors.length === 0,
    runtimeVersion: version.runtimeVersion,
    nativeModules: recordResult.nativeModules,
    recordedNativeModules: recordResult.recordedNativeModules,
    lockedVersions: recordResult.lockedVersions,
    errors,
  };
}

function main() {
  const result = checkAppConfig(APP_CONFIG_PATH);
  if (!result.ok) {
    console.error('Budget Mobile runtime version check FAILED:');
    for (const error of result.errors) console.error('  - ' + error);
    console.error(
      'Set expo.runtimeVersion to an explicit string, for example "budget-clerk-1.0.0", and keep apps/budget-mobile/runtime-native-modules.json in step with the native module set.',
    );
    process.exitCode = 1;
    return;
  }
  console.log('Budget Mobile runtime version OK: ' + result.runtimeVersion);
  console.log(
    'Native module record OK: ' +
      Object.keys(result.nativeModules).length +
      ' native modules recorded for ' +
      result.runtimeVersion +
      ' (resolved versions: ' +
      Object.keys(result.lockedVersions || {}).length +
      ')',
  );
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
