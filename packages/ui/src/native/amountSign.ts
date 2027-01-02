/**
 * Sign entry for the balance-alert amount field (`InlineAlertEditor`).
 *
 * Task `1a06bfdc`. The first delivery made a negative threshold *parseable*
 * and switched the iOS keyboard to `numbers-and-punctuation`, on the
 * assumption that the OS keyboard would offer a `-` key. Tom's on-device
 * test (2027-01-02) disproved that: iOS's numbers-and-punctuation keyboard
 * has no `-` in its primary pane, so the keyboard that pops up still offers
 * no way to type a negative amount. The task was reopened for a real fix.
 *
 * These helpers make sign entry KEYBOARD-INDEPENDENT. The editor renders an
 * explicit sign control, so the amount can be negated on any platform and on
 * any keyboard layout, instead of depending on what the OS chooses to offer.
 *
 * The sign is always the FIRST character of the value, which is exactly the
 * leading-`-` shape `parseThresholdCents` already knows how to parse.
 */

/**
 * True when the raw amount already carries a leading negative sign.
 */
export function isNegativeAmount(rawAmount: string): boolean {
  return /^\s*-/.test(rawAmount);
}

/**
 * Toggle the sign of a raw amount string.
 *
 * - A blank value starts a negative entry (`'-'`), so the user can type the
 *   digits straight after the sign.
 * - A value that already starts with `-` loses the sign.
 * - Any other value gains a leading `-`.
 *
 * The result is still a raw amount string for the same input field; the
 * parse decision stays in `parseThresholdCents`.
 */
export function toggleAmountSign(rawAmount: string): string {
  const trimmed = rawAmount.trim();
  if (trimmed === '') {
    return '-';
  }
  if (isNegativeAmount(trimmed)) {
    return trimmed.slice(1);
  }
  return `-${trimmed}`;
}
