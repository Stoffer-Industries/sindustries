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
// The value lives in app.json; the native module record lives beside it; the
// rule lives here.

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

/**
 * The packages that make up the app's NATIVE module set.
 *
 * The set is derived, not hand-listed, so it cannot rot:
 *   - `expo` and every `expo-*` direct dependency (the Expo native modules),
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
  const names = new Set();
  for (const name of Object.keys(deps)) {
    if (name === 'expo' || name.startsWith('expo-')) names.add(name);
  }
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    const name = Array.isArray(plugin) ? plugin[0] : plugin;
    if (typeof name === 'string' && name !== '' && Object.prototype.hasOwnProperty.call(deps, name)) {
      names.add(name);
    }
  }
  const modules = {};
  for (const name of [...names].sort()) modules[name] = deps[name];
  return modules;
}

/**
 * Compare the app's CURRENT native module set against the recorded set.
 *
 * @param {{config: object, record: object, dependencies: object, plugins: unknown[]}} input
 * @returns {{ok: boolean, errors: string[], nativeModules: object, recordedNativeModules: object}}
 */
export function evaluateNativeModuleRecord({ config, record, dependencies, plugins }) {
  const errors = [];
  const runtimeVersion =
    config && config.expo && typeof config.expo.runtimeVersion === 'string'
      ? config.expo.runtimeVersion.trim()
      : null;
  const current = collectNativeModules(dependencies, plugins);
  const recorded = record && typeof record.nativeModules === 'object' && record.nativeModules ? record.nativeModules : {};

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
  for (const name of Object.keys(current)) {
    if (!Object.prototype.hasOwnProperty.call(recorded, name)) {
      added.push(name + ' (' + current[name] + ')');
    } else if (recorded[name] !== current[name]) {
      changed.push(name + ' (' + recorded[name] + ' -> ' + current[name] + ')');
    }
  }
  for (const name of Object.keys(recorded)) {
    if (!Object.prototype.hasOwnProperty.call(current, name)) {
      removed.push(name + ' (' + recorded[name] + ')');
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

  return {
    ok: errors.length === 0,
    errors,
    nativeModules: current,
    recordedNativeModules: recorded,
  };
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

  const recordResult = evaluateNativeModuleRecord({ config, record, dependencies, plugins });
  errors.push(...recordResult.errors);

  return {
    ok: errors.length === 0,
    runtimeVersion: version.runtimeVersion,
    nativeModules: recordResult.nativeModules,
    recordedNativeModules: recordResult.recordedNativeModules,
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
      result.runtimeVersion,
  );
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
