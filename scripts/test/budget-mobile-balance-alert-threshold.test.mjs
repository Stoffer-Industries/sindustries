import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseThresholdCents } from '../../apps/budget-mobile/src/state/balanceAlertThreshold.ts';
import { isNegativeAmount, toggleAmountSign } from '../../packages/ui/src/native/amountSign.ts';

const DASHBOARD_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/DashboardScreen.tsx', import.meta.url),
  'utf8'
);

const NATIVE_UI_SOURCE = readFileSync(
  new URL('../../packages/ui/src/native/index.tsx', import.meta.url),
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

/**
 * The reopen (2027-01-02): Tom tested on-device and the number keyboard
 * "pops up and there's no way to enter in a negative". The first delivery
 * made a negative threshold PARSEABLE and switched the iOS keyboard to
 * `numbers-and-punctuation`, on the assumption that the OS keyboard offers
 * a `-` key. iOS does not put `-` in that keyboard's primary pane, so the
 * user still could not type a negative amount on a real device.
 *
 * The fix is an explicit sign control in the editor, so sign entry does not
 * depend on what the OS keyboard chooses to offer.
 */

test('the sign control toggles the leading sign of the raw amount', () => {
  assert.equal(toggleAmountSign(''), '-');
  assert.equal(toggleAmountSign('   '), '-');
  assert.equal(toggleAmountSign('500'), '-500');
  assert.equal(toggleAmountSign('500.00'), '-500.00');
  assert.equal(toggleAmountSign('-500'), '500');
  assert.equal(toggleAmountSign('-500.00'), '500.00');
  assert.equal(toggleAmountSign('-'), '');
  assert.equal(toggleAmountSign('-$500.00'), '$500.00');
});

test('the sign control is a round trip: toggling twice restores the amount', () => {
  for (const amount of ['500', '500.00', '-500.00', '$500']) {
    assert.equal(toggleAmountSign(toggleAmountSign(amount)), amount);
  }
});

test('the sign control produces a negative threshold the parser accepts', () => {
  // This is the contract that failed on-device: the value the user can
  // actually enter has to reach the parser as a negative threshold.
  const toggled = toggleAmountSign('500.00');
  assert.equal(toggled, '-500.00');
  assert.equal(isNegativeAmount(toggled), true);
  assert.equal(parseThresholdCents(toggled), -50000);
});

test('a blank amount can start a negative entry without becoming valid', () => {
  const toggled = toggleAmountSign('');
  assert.equal(toggled, '-');
  assert.equal(isNegativeAmount(toggled), true);
  // A bare sign is still invalid input - the toggle must not make a zero or
  // an incomplete amount saveable.
  assert.equal(parseThresholdCents(toggled), null);
});

test('the editor renders a sign control wired to the tested toggle', () => {
  // The component must call the tested helper, not keep a private copy.
  assert.match(NATIVE_UI_SOURCE, /from '\.\/amountSign'/);
  assert.match(NATIVE_UI_SOURCE, /toggleAmountSign\(amount\)/);

  // The sign control must be reachable in the editor, and it must carry an
  // accessible label - a bare glyph is not an entry affordance.
  assert.match(NATIVE_UI_SOURCE, /testID="balance-alert-amount-sign-toggle"/);
  assert.match(NATIVE_UI_SOURCE, /accessibilityLabel=/);
});

test('sign entry does not depend on the OS keyboard offering a minus key', () => {
  // Regression guard for the exact failure Tom hit: the editor must ship an
  // explicit sign control, so removing the keyboard type cannot remove the
  // ability to type a negative amount.
  assert.match(NATIVE_UI_SOURCE, /styles\.signToggle/);
  assert.match(NATIVE_UI_SOURCE, /styles\.amountRow/);
});

