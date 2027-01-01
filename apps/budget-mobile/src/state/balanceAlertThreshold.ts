/**
 * Parsing logic behind the balance-alert "amount" editor
 * (`InlineAlertEditor`, rendered by `DashboardScreen`).
 *
 * Task `1a06bfdc`: a credit-card account carries a naturally negative
 * balance, so a "notify me if balance drops below -$500" alert needs a
 * negative `thresholdCents`. The previous implementation stripped the `-`
 * character before parsing (`replace(/[^0-9.]/g, '')`) and then rejected any
 * non-positive result, so a negative threshold could never be saved.
 *
 * This module is the single source of truth for that parsing decision so it
 * can be unit-tested without a device — see
 * `scripts/test/budget-mobile-balance-alert-threshold.test.mjs`. The screen
 * must call this function rather than keep a private copy of the logic.
 */

/**
 * Parse a raw amount string (as typed into the `InlineAlertEditor` amount
 * field) into threshold cents.
 *
 * - Keeps a single leading `-` sign; strips every other non-digit,
 *   non-decimal-point character (currency symbols, thousands separators,
 *   stray whitespace, a second `-` anywhere else in the string).
 * - Returns `null` for anything that does not parse to a finite, non-zero
 *   number of cents (empty input, a bare "-", "$", "." etc.) — the caller is
 *   expected to treat `null` as "invalid amount" and keep rejecting NaN/zero
 *   exactly as before. Negative values are valid and are returned as-is.
 */
export function parseThresholdCents(rawAmount: string): number | null {
  const isNegative = /^\s*-/.test(rawAmount);
  const digitsAndPoint = rawAmount.replace(/[^0-9.]/g, '');
  if (!digitsAndPoint) {
    return null;
  }

  const parsed = parseFloat(digitsAndPoint);
  if (!Number.isFinite(parsed)) {
    return null;
  }

  const thresholdCents = Math.round((isNegative ? -parsed : parsed) * 100);
  if (!Number.isFinite(thresholdCents) || thresholdCents === 0) {
    return null;
  }

  return thresholdCents;
}
