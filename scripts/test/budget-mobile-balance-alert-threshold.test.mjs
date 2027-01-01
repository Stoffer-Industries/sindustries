import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseThresholdCents } from '../../apps/budget-mobile/src/state/balanceAlertThreshold.ts';

const DASHBOARD_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/DashboardScreen.tsx', import.meta.url),
  'utf8'
);

/**
 * Task `1a06bfdc`: a credit-card account carries a naturally negative
 * balance, so "notify me if balance drops below -$500" needs a negative
 * `thresholdCents` to reach the API. The previous implementation stripped
 * the `-` character before parsing and then rejected any non-positive
 * result, making a negative threshold impossible to save.
 */

test('a plain positive amount parses to positive cents', () => {
  assert.equal(parseThresholdCents('500'), 50000);
  assert.equal(parseThresholdCents('12.34'), 1234);
});

test('a negative amount string parses to the correct negative thresholdCents (AC3)', () => {
  assert.equal(parseThresholdCents('-500.00'), -50000);
  assert.equal(parseThresholdCents('-500'), -50000);
  assert.equal(parseThresholdCents('-0.50'), -50);
});

test('currency formatting around a negative amount is tolerated', () => {
  assert.equal(parseThresholdCents('-$500.00'), -50000);
  assert.equal(parseThresholdCents(' -500 '), -50000);
});

test('zero and empty input are rejected, not silently coerced', () => {
  assert.equal(parseThresholdCents('0'), null);
  assert.equal(parseThresholdCents('0.00'), null);
  assert.equal(parseThresholdCents('-0'), null);
  assert.equal(parseThresholdCents(''), null);
  assert.equal(parseThresholdCents('-'), null);
  assert.equal(parseThresholdCents('$'), null);
});

test('non-numeric input is rejected as NaN, not coerced to 0', () => {
  assert.equal(parseThresholdCents('abc'), null);
  assert.equal(parseThresholdCents('--'), null);
});

test('the screen is wired to the tested parsing logic, not a private copy', () => {
  // The logic under test must be the logic the screen runs, otherwise the
  // assertions above prove nothing about the app.
  assert.match(DASHBOARD_SOURCE, /from '\.\.\/state\/balanceAlertThreshold'/);
  assert.match(DASHBOARD_SOURCE, /parseThresholdCents\(editorState\.amount\)/);

  // The screen must not keep a private copy of the old stripping logic.
  assert.doesNotMatch(DASHBOARD_SOURCE, /replace\(\/\[\^0-9\.\]\/g, ''\)/);
  assert.doesNotMatch(DASHBOARD_SOURCE, /thresholdCents <= 0/);
});
