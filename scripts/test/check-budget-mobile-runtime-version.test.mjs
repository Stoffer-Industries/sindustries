import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  APP_CONFIG_PATH,
  checkAppConfig,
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
