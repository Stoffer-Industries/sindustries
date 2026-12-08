import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  APP_CONFIG_PATH,
  APP_PACKAGE_PATH,
  NATIVE_MODULE_RECORD_PATH,
  checkAppConfig,
  collectNativeModules,
  evaluateNativeModuleRecord,
  evaluateRuntimeVersion,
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

test('the native module set covers expo, expo-* and config plugin packages', () => {
  const modules = collectNativeModules(
    { expo: '~54.0.34', 'expo-crypto': '~15.0.9', '@clerk/expo': '^4.17.5', react: '19.1.0' },
    ['expo-secure-store', ['@clerk/expo', { appleSignIn: false }]],
  );
  assert.deepEqual(modules, {
    '@clerk/expo': '^4.17.5',
    expo: '~54.0.34',
    'expo-crypto': '~15.0.9',
  });
});

test('rejects a native module record whose runtime version disagrees with the app config', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: { runtimeVersion: 'budget-clerk-1.0.0', nativeModules: {} },
    dependencies: {},
    plugins: [],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /names runtime version "budget-clerk-1\.0\.0"/);
});

test('rejects a native module added since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: { runtimeVersion: 'budget-clerk-1.0.1', nativeModules: { 'expo-crypto': '~15.0.9' } },
    dependencies: { 'expo-crypto': '~15.0.9', 'expo-notifications': '~0.32.17' },
    plugins: [],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /added expo-notifications/);
});

test('rejects a native module removed since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: {
      runtimeVersion: 'budget-clerk-1.0.1',
      nativeModules: { 'expo-crypto': '~15.0.9', 'expo-secure-store': '~15.0.8' },
    },
    dependencies: { 'expo-crypto': '~15.0.9' },
    plugins: [],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /removed expo-secure-store/);
});

test('rejects a native module whose version changed since the record was written', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: { runtimeVersion: 'budget-clerk-1.0.1', nativeModules: { 'expo-crypto': '~15.0.9' } },
    dependencies: { 'expo-crypto': '~16.0.0' },
    plugins: [],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /changed expo-crypto \(~15\.0\.9 -> ~16\.0\.0\)/);
});

test('ignores a change to a dependency that is not a native module', () => {
  const result = evaluateNativeModuleRecord({
    config: { expo: { runtimeVersion: 'budget-clerk-1.0.1' } },
    record: { runtimeVersion: 'budget-clerk-1.0.1', nativeModules: { 'expo-crypto': '~15.0.9' } },
    dependencies: { 'expo-crypto': '~15.0.9', '@react-navigation/native': '^7.2.3' },
    plugins: [],
  });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('the repository native module record passes the guard', () => {
  const result = checkAppConfig(APP_CONFIG_PATH, {
    recordPath: NATIVE_MODULE_RECORD_PATH,
    packagePath: APP_PACKAGE_PATH,
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.ok(result.nativeModules['expo-crypto']);
  assert.ok(result.nativeModules['@clerk/expo']);
});
