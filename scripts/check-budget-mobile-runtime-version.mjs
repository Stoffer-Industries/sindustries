#!/usr/bin/env node
// Guard: Budget Mobile must not use an SDK-derived runtime version.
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
// it. The value lives in app.json; the rule lives here.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_CONFIG_PATH = join(HERE, '..', 'apps', 'budget-mobile', 'app.json');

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

export function checkAppConfig(filePath) {
  let config;
  try {
    config = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return { ok: false, runtimeVersion: null, errors: ['cannot read ' + filePath + ': ' + error.message] };
  }
  return evaluateRuntimeVersion(config);
}

function main() {
  const result = checkAppConfig(APP_CONFIG_PATH);
  if (!result.ok) {
    console.error('Budget Mobile runtime version check FAILED:');
    for (const error of result.errors) console.error('  - ' + error);
    console.error('Set expo.runtimeVersion to an explicit string, for example "budget-clerk-1.0.0".');
    process.exitCode = 1;
    return;
  }
  console.log('Budget Mobile runtime version OK: ' + result.runtimeVersion);
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
