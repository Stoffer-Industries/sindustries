/**
 * Task `bdd000e5` — the Spend tab's weekly bar chart must show real weeks.
 *
 * The chart used to be built by slicing ONE aggregate category list and
 * multiplying two of the slices by arbitrary constants (0.72 / 0.9). All four
 * bars therefore described the same totals, and a bar whose slice came back
 * empty (fewer than two spend categories in the loaded data) rendered as a
 * blank bar — the empty-bar symptom Tom reported.
 *
 * This module buckets every spend transaction into the calendar week that
 * owns its `occurredAt` date and aggregates spend per category inside that
 * week. Weeks start on Monday (the NZ convention) and the window is anchored
 * on the current week, so the chart always shows the trailing N calendar
 * weeks and a week with no spending is a legitimately empty bar.
 */

export const WEEK_COUNT = 4;

import { isSpendTransaction } from './transactionAmount.ts';

export type WeeklySpendTxn = {
  amountCents: number;
  category?: string | null;
  occurredAt?: string | number | Date | null;
  /** The API's spend signal. Absent only on legacy/demo rows. */
  direction?: 'debit' | 'credit' | null;
};

export type WeeklyBarSegment = {
  key: string;
  value: number;
  color: string;
};

export type WeeklyBar = {
  label: string;
  segments: WeeklyBarSegment[];
  totalCents: number;
  weekStart: Date;
  weekEnd: Date;
};

export type WeeklyBarsOptions = {
  colorForCategory: (category: string) => string;
  now?: Date;
  weeks?: number;
};

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Monday 00:00 local time of the calendar week that owns `date`. */
export function startOfWeek(date: Date): Date {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const mondayOffset = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - mondayOffset);
  return start;
}

/** Parse an API timestamp (ISO string) / epoch millis / Date, or null. */
export function toTransactionDate(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `5 Jan` — the week-start date, so every bar says which real week it is. */
export function formatWeekLabel(weekStart: Date): string {
  return `${weekStart.getDate()} ${MONTH_LABELS[weekStart.getMonth()]}`;
}

/**
 * Spend is decided by the API's `direction` column, NOT by the sign of
 * `amountCents` - the API stores magnitudes. See
 * `apps/budget-mobile/src/state/transactionAmount.ts`.
 */
function isSpend(txn: WeeklySpendTxn | null | undefined): boolean {
  return isSpendTransaction(txn);
}

/**
 * The trailing `weeks` calendar weeks, oldest first.
 *
 * The window is anchored on the current week. If the data reaches into a
 * later week (a future-dated transaction), the window follows it so the
 * newest data is never hidden off the right-hand edge.
 */
export function buildWeekWindow(
  transactions: WeeklySpendTxn[] | null | undefined,
  now: Date = new Date(),
  weeks: number = WEEK_COUNT
): Date[] {
  const weekCount = Math.max(1, weeks);
  let anchor = startOfWeek(now);

  for (const txn of transactions ?? []) {
    if (!isSpend(txn)) continue;
    const when = toTransactionDate(txn.occurredAt);
    if (!when) continue;
    const weekStart = startOfWeek(when);
    if (weekStart.getTime() > anchor.getTime()) anchor = weekStart;
  }

  const starts: Date[] = [];
  for (let offset = weekCount - 1; offset >= 0; offset -= 1) {
    const start = new Date(anchor);
    start.setDate(start.getDate() - offset * 7);
    starts.push(start);
  }
  return starts;
}

/** The spend transactions that fall inside `window` (oldest → newest week). */
export function selectWindowTransactions(
  transactions: WeeklySpendTxn[] | null | undefined,
  window: Date[]
): WeeklySpendTxn[] {
  if (!window.length) return [];
  const first = window[0].getTime();
  const last = window[window.length - 1].getTime() + 7 * 24 * 60 * 60 * 1000;

  return (transactions ?? []).filter((txn) => {
    if (!isSpend(txn)) return false;
    const when = toTransactionDate(txn.occurredAt);
    if (!when) return false;
    const time = when.getTime();
    return time >= first && time < last;
  });
}

/** One bar per calendar week, with per-category segments for that week only. */
export function buildWeeklySpendBars(
  transactions: WeeklySpendTxn[] | null | undefined,
  options: WeeklyBarsOptions
): WeeklyBar[] {
  const weekCount = Math.max(1, options.weeks ?? WEEK_COUNT);
  const now = options.now ?? new Date();
  const weekStarts = buildWeekWindow(transactions, now, weekCount);

  const buckets = new Map<number, Map<string, number>>();
  for (const start of weekStarts) buckets.set(start.getTime(), new Map());

  for (const txn of transactions ?? []) {
    if (!isSpend(txn)) continue;
    const when = toTransactionDate(txn.occurredAt);
    if (!when) continue;
    const bucket = buckets.get(startOfWeek(when).getTime());
    if (!bucket) continue; // outside the trailing window
    const category = txn.category?.trim() || 'other';
    bucket.set(category, (bucket.get(category) ?? 0) + Math.abs(txn.amountCents));
  }

  return weekStarts.map((weekStart) => {
    const bucket = buckets.get(weekStart.getTime())!;
    const segments = [...bucket.entries()]
      .map(([category, value]) => ({
        key: category,
        value,
        color: options.colorForCategory(category)
      }))
      .sort((a, b) => b.value - a.value);

    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);

    return {
      label: formatWeekLabel(weekStart),
      segments,
      totalCents: segments.reduce((sum, segment) => sum + segment.value, 0),
      weekStart,
      weekEnd
    };
  });
}
