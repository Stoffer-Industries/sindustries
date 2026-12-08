import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  APP_CONFIG_PATH,
  APP_PACKAGE_PATH,
  LOCKFILE_PATH,
  NATIVE_MODULE_RECORD_PATH,
  checkAppConfig,
  collectNativeModuleNames,
  collectNativeModules,
  evaluateNativeModuleRecord,
  evaluateRuntimeVersion,
  resolveLockedVersions,
} from '../check-budget-mobile-runtime-version.mjs';

test('rejects the sdkVersion policy', () => {
  const result = evaluateRuntimeVersion({ expo: { runtimeVersion: { policy: 'sdkVersion' } } });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
});

test('rejects a missing runtime version', () => {
  assert.equal(evaluateRuntimeVersion({ expo: {} }).ok, false);
  assert.equal(evaluateRuntimeVersion({}).ok, false);
});

test('rejects an SDK-derived runtime version', () => {
  assert.equal(evaluateRuntimeVersion({ expo: { runtimeVersion: 'exposdk:54.0.0' } }).ok, false);
});

test('rejects an empty runtime version', () => {
  assert.equal(evaluateRuntimeVersion({ expo: { runtimeVersion: '   ' } }).ok, false);
});

test('accepts an explicit runtime version', () => {
  const result = evaluateRuntimeVersion({ expo: { runtimeVersion: 'budget-clerk-1.0.0' } });
  assert.equal(result.ok, true);
  assert.equal(result.runtimeVersion, 'budget-clerk-1.0.0');
});

test('the repository app config passes the guard', () => {
  const config = JSON.parse(readFileSync(APP_CONFIG_PATH, 'utf8'));
  const result = evaluateRuntimeVersion(config);
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('checkAppConfig reports a readable error for a missing file', () => {
  const result = checkAppConfig('/nonexistent/app.json');
  assert.equal(result.ok, false);
});

test('the native module set covers expo, expo-*, react-native-* and config plugin packages', () => {
  const modules = collectNativeModules(
    {
      expo: '~54.0.34',
      'expo-crypto': '~15.0.9',
      '@clerk/expo': '^4.17.5',
      'react-native': '0.81.5',
      'react-native-screens': '~4.16.0',
      react: '19.1.0',
      '@react-navigation/native': '^7.2.2',
    },
    ['expo-secure-store', ['@clerk/expo', { appleSignIn: false }]],
  );
  assert.deepEqual(modules, {
    '@clerk/expo': '^4.17.5',
    expo: '~54.0.34',
    'expo-crypto': '~15.0.9',
    'react-native': '0.81.5',
    'react-native-screens': '~4.16.0',
  });
  assert.deepEqual(collectNativeModuleNames({ expo: '~54.0.34', react: '19.1.0' }, []), ['expo']);
});

test('rejects a native module record whose runtime version disagrees with the app config', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: { runtimeVersion: 'budget-clerk-1.0.0', nativeModules: {} },
    dependencies: {},
    plugins: [],
    lockedVersions: {},
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /names runtime version "budget-clerk-1\.0\.0"/);
});

test('rejects a native module added since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.9', 'expo-notifications': '~0.32.17' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.9', 'expo-notifications': '0.32.17' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /added expo-notifications/);
});

test('rejects a native module removed since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: {
        'expo-crypto': { range: '~15.0.9', version: '15.0.9' },
        'expo-secure-store': { range: '~15.0.8', version: '15.0.8' },
      },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.9' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /removed expo-secure-store/);
});

test('rejects a native module whose declared range changed since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.10' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.9' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /declared range of a native module changed .*expo-crypto/);
});

test('rejects a native module whose resolved version changed since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.10' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /changed expo-crypto \(15\.0\.9 -> 15\.0\.10\)/);
});

test('rejects a lockfile-only native version drift that leaves every declared range untouched', () => {
  // The regression this guard exists for: npm moved expo-crypto from 15.0.9 to
  // 15.0.10 inside ~15.0.9. The declared range still satisfies the locked
  // version, so a range-only comparison stays green while the binary's native
  // module set has changed.
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.10' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /changed expo-crypto \(15\.0\.9 -> 15\.0\.10\)/);
});

test('rejects a lockfile-only drift of a react-native module that leaves every declared range untouched', () => {
  // The React Native half of the native surface has the same drift shape as
  // the Expo half: npm moved react-native-safe-area-context from 5.6.0 to
  // 5.6.2 inside ~5.6.0, so every declared range still satisfies the locked
  // version while the binary's native code changed.
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: {
        'react-native-safe-area-context': { range: '~5.6.0', version: '5.6.0' },
      },
    },
    dependencies: { 'react-native-safe-area-context': '~5.6.0' },
    plugins: [],
    lockedVersions: { 'react-native-safe-area-context': '5.6.2' },
  });
  assert.equal(result.ok, false);
  assert.match(
    result.errors.join(' '),
    /changed react-native-safe-area-context \(5\.6\.0 -> 5\.6\.2\)/,
  );
});

test('the repository native module record covers the react-native native surface', () => {
  const result = checkAppConfig(APP_CONFIG_PATH, {
    recordPath: NATIVE_MODULE_RECORD_PATH,
    packagePath: APP_PACKAGE_PATH,
    lockPath: LOCKFILE_PATH,
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.ok(result.nativeModules['react-native'], 'the RN runtime is a native build input');
  assert.ok(result.nativeModules['react-native-screens']);
  assert.ok(result.lockedVersions['react-native']);
});

test('rejects a record entry that does not capture the resolved version', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': '~15.0.9' },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.9' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /must record both the declared range and the resolved version/);
});

test('rejects a native module the lockfile does not resolve', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
    lockedVersions: {},
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /lockfile does not resolve expo-crypto/);
});

test('ignores a change to a dependency that is not a native module', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': { range: '~15.0.9', version: '15.0.9' } },
    },
    dependencies: { 'expo-crypto': '~15.0.9', '@react-navigation/native': '^7.2.3' },
    plugins: [],
    lockedVersions: { 'expo-crypto': '15.0.9' },
  });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('resolves the locked version from the workspace before the hoisted root copy', () => {
  const lockfile = {
    packages: {
      'node_modules/expo-auth-session': { version: '7.0.8' },
      'apps/budget-mobile/node_modules/expo-auth-session': { version: '7.0.11' },
    },
  };
  const resolved = resolveLockedVersions(lockfile, ['expo-auth-session'], 'apps/budget-mobile');
  assert.deepEqual(resolved.versions, { 'expo-auth-session': '7.0.11' });
  assert.deepEqual(resolved.unresolved, []);
});

test('reports a native module the lockfile cannot resolve', () => {
  const resolved = resolveLockedVersions({ packages: {} }, ['expo-crypto'], 'apps/budget-mobile');
  assert.deepEqual(resolved.versions, {});
  assert.deepEqual(resolved.unresolved, ['expo-crypto']);
});

test('the repository native module record passes the guard', () => {
  const result = checkAppConfig(APP_CONFIG_PATH, {
    recordPath: NATIVE_MODULE_RECORD_PATH,
    packagePath: APP_PACKAGE_PATH,
    lockPath: LOCKFILE_PATH,
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.ok(result.nativeModules['expo-crypto']);
  assert.ok(result.nativeModules['@clerk/expo']);
  assert.ok(result.lockedVersions['expo-crypto']);
});

test('the repository record captures the resolved version, not only the range', () => {
  const record = JSON.parse(readFileSync(NATIVE_MODULE_RECORD_PATH, 'utf8'));
  const lockfile = JSON.parse(readFileSync(LOCKFILE_PATH, 'utf8'));
  for (const [name, entry] of Object.entries(record.nativeModules)) {
    assert.equal(typeof entry.version, 'string', name + ' must record a resolved version');
    const resolved = resolveLockedVersions(lockfile, [name], 'apps/budget-mobile');
    assert.equal(
      resolved.versions[name],
      entry.version,
      name + ' must record the version the lockfile resolves',
    );
  }
});
