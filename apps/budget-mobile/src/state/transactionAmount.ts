/**
 * Task `bdd000e5` — what counts as SPEND is the API's `direction`, not the
 * sign of `amountCents`.
 *
 * budget-api stores `amountCents` as an ABSOLUTE value and carries the
 * debit/credit meaning in a separate `direction` column ('debit' | 'credit')
 * (see services/budget-api/src/routes/transactions.ts, which returns both).
 * The mobile app used to infer spend from `amountCents < 0`, which is never
 * true for a live transaction. Every live row was therefore rejected as
 * "not spend": the weekly chart rendered empty, the headline total was zero
 * and the category breakdown was empty. The demo rows carried hand-written
 * negative amounts, which is why the Spend tab flashed up for a second (the
 * demo rows) and then went blank (the live rows arrived).
 *
 * This module is the ONE place that decides what a spend is, and the ONE
 * place that turns a transaction into a displayable signed amount.
 */

export type TransactionDirection = 'debit' | 'credit';

export type AmountedTransaction = {
  amountCents: number;
  direction?: TransactionDirection | null;
};

/**
 * Is this transaction spend (money out)?
 *
 * The API's contract wins: a row that carries `direction` is a spend exactly
 * when `direction === 'debit'`. Rows with no `direction` are legacy/demo rows
 * that carry a signed amount, so the sign is the only signal available.
 */
export function isSpendTransaction(txn: AmountedTransaction | null | undefined): boolean {
  if (!txn || typeof txn.amountCents !== 'number') return false;
  if (txn.direction) return txn.direction === 'debit';
  return txn.amountCents < 0;
}

/** Is this transaction money in (payroll, refunds, transfers in)? */
export function isIncomeTransaction(txn: AmountedTransaction | null | undefined): boolean {
  if (!txn || typeof txn.amountCents !== 'number') return false;
  if (txn.direction) return txn.direction === 'credit';
  return txn.amountCents > 0;
}

/**
 * The amount as it should be DISPLAYED: negative for spend, positive for
 * income. The API stores magnitudes, so the sign has to come from
 * `direction`. Legacy/demo rows already carry a signed amount and are passed
 * through unchanged.
 */
export function signedAmountCents(txn: AmountedTransaction | null | undefined): number {
  if (!txn || typeof txn.amountCents !== 'number') return 0;
  if (txn.direction) {
    return txn.direction === 'debit' ? -Math.abs(txn.amountCents) : Math.abs(txn.amountCents);
  }
  return txn.amountCents;
}
