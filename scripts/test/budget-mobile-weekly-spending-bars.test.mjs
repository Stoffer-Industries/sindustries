import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  buildWeekWindow,
  buildWeeklySpendBars,
  selectWindowTransactions,
  startOfWeek
} from '../../apps/budget-mobile/src/state/weeklySpendingBars.ts';

const SCREEN_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/TransactionsScreen.tsx', import.meta.url),
  'utf8'
);

const UI_SOURCE = readFileSync(
  new URL('../../packages/ui/src/native/index.tsx', import.meta.url),
  'utf8'
);

const colorForCategory = (category) => `color:${category}`;

// Monday 4 Jan 2027 is the Monday of the anchor week; the three weeks before
// it start on 28 Dec 2026, 21 Dec 2026 and 14 Dec 2026.
const NOW = new Date(2027, 0, 6, 12, 0, 0);
const MON_4_JAN = new Date(2027, 0, 4);
const SUN_10_JAN = new Date(2027, 0, 10);
const MON_11_JAN = new Date(2027, 0, 11);
const TUE_29_DEC = new Date(2026, 11, 29);

test('every bar is built from its own week, not a slice of one aggregate (AC1)', () => {
  const bars = buildWeeklySpendBars(
    [
      { amountCents: -1000, category: 'groceries', occurredAt: MON_4_JAN.toISOString() },
      { amountCents: -500, category: 'dining', occurredAt: new Date(2027, 0, 6).toISOString() },
      { amountCents: -2000, category: 'groceries', occurredAt: TUE_29_DEC.toISOString() }
    ],
    { colorForCategory, now: NOW }
  );

  assert.equal(bars.length, 4);
  // Oldest week first, every bar labelled with its real week-start date.
  assert.deepEqual(bars.map((bar) => bar.label), ['14 Dec', '21 Dec', '28 Dec', '4 Jan']);

  // The current week holds only the two transactions that really happened in it.
  const current = bars[3];
  assert.equal(current.totalCents, 1500);
  assert.deepEqual(
    current.segments.map((segment) => [segment.key, segment.value]),
    [
      ['groceries', 1000],
      ['dining', 500]
    ]
  );

  // The previous week holds only its own transaction - not a scaled copy.
  const previous = bars[2];
  assert.equal(previous.totalCents, 2000);
  assert.deepEqual(previous.segments.map((segment) => segment.key), ['groceries']);
});

test('weeks are real calendar weeks that start on Monday (AC1)', () => {
  // Sunday 10 Jan still belongs to the week that began on Monday 4 Jan.
  assert.equal(startOfWeek(SUN_10_JAN).getDate(), 4);
  assert.equal(startOfWeek(SUN_10_JAN).getMonth(), 0);
  // The next Monday starts a new week.
  assert.equal(startOfWeek(MON_11_JAN).getDate(), 11);

  const window = buildWeekWindow([], NOW, 4);
  assert.equal(window.length, 4);
  for (const start of window) {
    assert.equal(start.getDay(), 1); // Monday
  }
  // Consecutive weeks are exactly seven days apart.
  assert.equal(window[1].getTime() - window[0].getTime(), 7 * 24 * 60 * 60 * 1000);
  assert.equal(window[3].getTime() - window[0].getTime(), 21 * 24 * 60 * 60 * 1000);
});

test('a week with zero transactions is an empty bar, not a broken one (AC2)', () => {
  const bars = buildWeeklySpendBars(
    [{ amountCents: -1000, category: 'groceries', occurredAt: MON_4_JAN.toISOString() }],
    { colorForCategory, now: NOW }
  );

  const empty = bars[0];
  assert.deepEqual(empty.segments, []);
  assert.equal(empty.totalCents, 0);

  // The bar component draws a muted baseline marker for a week with no
  // segments, so "nothing spent" cannot be mistaken for a failed render.
  assert.match(UI_SOURCE, /bar\.segments\.length === 0/);
  assert.match(UI_SOURCE, /fill=\{b\.border\.default\}/);
});

test('a week with a single category still renders that bar (AC2)', () => {
  const bars = buildWeeklySpendBars(
    [{ amountCents: -2750, category: 'dining', occurredAt: TUE_29_DEC.toISOString() }],
    { colorForCategory, now: NOW }
  );

  const single = bars[2];
  assert.equal(single.segments.length, 1);
  assert.equal(single.segments[0].key, 'dining');
  assert.equal(single.segments[0].value, 2750);
  assert.equal(single.totalCents, 2750);
});

test('income is not counted as spending, and stale data falls outside the window', () => {
  const bars = buildWeeklySpendBars(
    [
      { amountCents: 328000, category: 'transfers', occurredAt: MON_4_JAN.toISOString() },
      { amountCents: -900, category: 'groceries', occurredAt: new Date(2026, 9, 1).toISOString() }
    ],
    { colorForCategory, now: NOW }
  );

  assert.equal(bars[3].totalCents, 0);
  assert.deepEqual(bars[3].segments, []);
  assert.equal(bars[0].totalCents, 0);
});

test('the window follows the newest data when a transaction is future-dated', () => {
  const future = new Date(2027, 0, 20, 9, 0, 0);
  const window = buildWeekWindow(
    [{ amountCents: -100, category: 'dining', occurredAt: future.toISOString() }],
    NOW,
    4
  );
  assert.equal(window[3].getDate(), 18);
  assert.equal(window[3].getDay(), 1);
});

test('selectWindowTransactions returns only the spend inside the window', () => {
  const transactions = [
    { amountCents: -1000, category: 'groceries', occurredAt: MON_4_JAN.toISOString() },
    { amountCents: -2000, category: 'dining', occurredAt: TUE_29_DEC.toISOString() },
    { amountCents: -3000, category: 'travel', occurredAt: new Date(2026, 0, 5).toISOString() },
    { amountCents: 5000, category: 'transfers', occurredAt: MON_4_JAN.toISOString() }
  ];
  const window = buildWeekWindow(transactions, NOW, 4);
  const selected = selectWindowTransactions(transactions, window);

  assert.equal(selected.length, 2);
  assert.deepEqual(
    selected.map((txn) => txn.amountCents),
    [-1000, -2000]
  );
});

test('the screen runs the tested bucketing logic, not a private copy (AC1, AC3)', () => {
  assert.match(SCREEN_SOURCE, /from '\.\.\/state\/weeklySpendingBars'/);
  assert.match(SCREEN_SOURCE, /buildWeeklySpendBars\(data, \{ colorForCategory, now, weeks: WEEK_COUNT \}\)/);

  // The fabricated bar construction is gone: no aggregate slicing, no
  // arbitrary multipliers.
  assert.doesNotMatch(SCREEN_SOURCE, /categoryRows\.slice\(/);
  assert.doesNotMatch(SCREEN_SOURCE, /\* 0\.72/);
  assert.doesNotMatch(SCREEN_SOURCE, /\* 0\.9/);
});

test('the screen reads the real transaction date from the API payload', () => {
  assert.match(SCREEN_SOURCE, /occurredAt\?: string \| null/);
  assert.match(SCREEN_SOURCE, /txn\.category \|\| 'other'/);
});
