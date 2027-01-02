import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  isIncomeTransaction,
  isSpendTransaction,
  signedAmountCents
} from '../../apps/budget-mobile/src/state/transactionAmount.ts';

import { buildWeeklySpendBars } from '../../apps/budget-mobile/src/state/weeklySpendingBars.ts';

const SCREEN_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/TransactionsScreen.tsx', import.meta.url),
  'utf8'
);

const CATEGORY_SCREEN_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/CategoryTransactionsScreen.tsx', import.meta.url),
  'utf8'
);

const DASHBOARD_SCREEN_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/DashboardScreen.tsx', import.meta.url),
  'utf8'
);

// The screens that display transaction amounts.
const TRANSACTION_SCREEN_SOURCES = {
  'TransactionsScreen.tsx': SCREEN_SOURCE,
  'CategoryTransactionsScreen.tsx': CATEGORY_SCREEN_SOURCE
};

const ALL_SCREEN_SOURCES = {
  ...TRANSACTION_SCREEN_SOURCES,
  'DashboardScreen.tsx': DASHBOARD_SCREEN_SOURCE
};

/**
 * The detail-sheet subtitle expression, as source text.
 *
 * The detail sheet has to show the amount the LIST ROW showed. `formatCents`
 * only prefixes a minus when the number it is handed is negative, so the
 * detail sheet must be given the SIGNED amount (`signedAmountCents`): the
 * stored `amountCents` is a magnitude, and formatting it directly renders a
 * live debit as a positive spend and a credit as a spend too.
 */
function detailSheetSubtitle(source) {
  const match = source.match(/subtitle=\{detailTxn \?[^\n]*?\}/);
  return match ? match[0] : '';
}

/**
 * A screen must never format a transaction's raw `amountCents`. The stored
 * value is a magnitude; displaying it un-signed loses the direction, so the
 * sign has to come from `signedAmountCents`.
 */
const RAW_TRANSACTION_AMOUNT = /formatCents\(\s*\w*(?:txn|transaction)\w*\.amountCents\s*\)/i;

const NOW = new Date(2027, 0, 6, 12, 0, 0);
const colorForCategory = (category) => `color:${category}`;

test('a live API row is spend because its direction is debit, not because of its amount sign', () => {
  // budget-api stores the MAGNITUDE in amountCents and the debit/credit
  // meaning in a separate `direction` column.
  const txn = { amountCents: 8420, direction: 'debit' };
  assert.equal(isSpendTransaction(txn), true);
  assert.equal(isIncomeTransaction(txn), false);
  assert.equal(signedAmountCents(txn), -8420);
});

test('payroll is money in, never spend', () => {
  const txn = { amountCents: 328000, direction: 'credit' };
  assert.equal(isSpendTransaction(txn), false);
  assert.equal(isIncomeTransaction(txn), true);
  assert.equal(signedAmountCents(txn), 328000);
});

test('the sign of amountCents is NOT the spend signal (the bug this task reopened)', () => {
  // A positive amount with no `direction` is the shape the API sends when the
  // client ignores `direction`. It must NOT be spend - the old `amountCents <
  // 0` test called it spend and the tab went blank. With no `direction` the
  // row is a legacy/demo row, so the legacy signed convention applies:
  // negative is spend, positive is income.
  assert.equal(isSpendTransaction({ amountCents: 8420 }), false);
  assert.equal(isIncomeTransaction({ amountCents: 8420 }), true);
  // A negative amount with an explicit direction still obeys the direction.
  assert.equal(isSpendTransaction({ amountCents: -8420, direction: 'debit' }), true);
  assert.equal(isSpendTransaction({ amountCents: -8420, direction: 'credit' }), false);
});

test('legacy signed rows (the demo rows) still behave as before', () => {
  assert.equal(isSpendTransaction({ amountCents: -8420 }), true);
  assert.equal(isIncomeTransaction({ amountCents: -8420 }), false);
  assert.equal(signedAmountCents({ amountCents: -8420 }), -8420);
  assert.equal(isSpendTransaction({ amountCents: 328000 }), false);
  assert.equal(isIncomeTransaction({ amountCents: 328000 }), true);
  assert.equal(signedAmountCents({ amountCents: 328000 }), 328000);
});

test('the weekly chart draws real bars from API-shaped transactions', () => {
  const bars = buildWeeklySpendBars(
    [
      { amountCents: 8420, direction: 'debit', category: 'groceries', occurredAt: new Date(2027, 0, 5).toISOString() },
      { amountCents: 2499, direction: 'debit', category: 'subscriptions', occurredAt: new Date(2027, 0, 6).toISOString() },
      { amountCents: 328000, direction: 'credit', category: 'transfers', occurredAt: new Date(2027, 0, 4).toISOString() }
    ],
    { colorForCategory, now: NOW }
  );

  const current = bars[3];
  assert.equal(current.totalCents, 10919);
  assert.deepEqual(
    current.segments.map((segment) => [segment.key, segment.value]),
    [
      ['groceries', 8420],
      ['subscriptions', 2499]
    ]
  );
  // The payroll credit is not spend, so it is nowhere in the chart.
  assert.equal(
    bars.some((bar) => bar.segments.some((segment) => segment.key === 'transfers')),
    false
  );
});

test('the chart renders empty bars (not broken ones) when every row is a credit', () => {
  const bars = buildWeeklySpendBars(
    [{ amountCents: 328000, direction: 'credit', category: 'transfers', occurredAt: new Date(2027, 0, 4).toISOString() }],
    { colorForCategory, now: NOW }
  );
  assert.equal(bars.length, 4);
  for (const bar of bars) {
    assert.deepEqual(bar.segments, []);
    assert.equal(bar.totalCents, 0);
  }
});

test('the Spend screen does not infer spend from the amount sign', () => {
  assert.equal(SCREEN_SOURCE.includes('amountCents < 0'), false);
  assert.equal(SCREEN_SOURCE.includes('isSpendTransaction'), true);
  assert.equal(SCREEN_SOURCE.includes('isIncomeTransaction'), true);
  // A CALL, not the bare word: the bare word was satisfied by the list row
  // alone, which is how the detail sheet stayed wrong under a green suite.
  assert.match(SCREEN_SOURCE, /signedAmountCents\(/);
});

test('the category transaction screen does not infer spend from the amount sign', () => {
  assert.equal(CATEGORY_SCREEN_SOURCE.includes('amountCents < 0'), false);
  assert.equal(CATEGORY_SCREEN_SOURCE.includes('isSpendTransaction'), true);
  assert.equal(CATEGORY_SCREEN_SOURCE.includes('isIncomeTransaction'), true);
  assert.match(CATEGORY_SCREEN_SOURCE, /signedAmountCents\(/);
});

test('the transaction detail sheet shows the signed amount, not the stored magnitude', () => {
  for (const [name, source] of Object.entries(TRANSACTION_SCREEN_SOURCES)) {
    const subtitle = detailSheetSubtitle(source);
    assert.notEqual(subtitle, '', `${name} must render a detail-sheet subtitle`);
    assert.match(
      subtitle,
      /formatCents\(\s*signedAmountCents\(\s*detailTxn\s*\)\s*\)/,
      `${name}: the detail sheet must format the SIGNED amount`
    );
    assert.doesNotMatch(
      subtitle,
      /\.amountCents/,
      `${name}: the detail sheet must not format the raw stored amount`
    );
  }
});

test('the list row and the detail sheet format the same amount', () => {
  for (const [name, source] of Object.entries(TRANSACTION_SCREEN_SOURCES)) {
    assert.match(
      source,
      /amount=\{formatCents\(signedAmountCents\(txn\)\)\}/,
      `${name}: the list row must format the signed amount`
    );
  }
});

test('no screen formats a transaction row\'s raw amount', () => {
  for (const [name, source] of Object.entries(ALL_SCREEN_SOURCES)) {
    assert.doesNotMatch(
      source,
      RAW_TRANSACTION_AMOUNT,
      `${name} formats a transaction's raw amountCents, which drops the direction`
    );
  }
});
