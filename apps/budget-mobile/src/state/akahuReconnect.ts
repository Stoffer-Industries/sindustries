/**
 * The reconnect-prompt decision logic for the Akahu sync surface.
 *
 * Task `c92b31a0` AC2 asks the mobile app to surface a clear, persistent
 * "Reconnect <account>" prompt when a linked account is inactive, instead of
 * only ever showing "Sync complete".
 *
 * The logic lives here, outside the screen, because the only deterministic way
 * to evidence AC2 is to drive the decision with a sync response that carries an
 * inactive account. The live Akahu account is currently ACTIVE, so the prompt
 * cannot be shown on a device; a pure function that both the screen and a unit
 * test call is what makes the behaviour checkable without one.
 *
 * `scripts/test/budget-mobile-akahu-reconnect.test.mjs` drives this module
 * with a sync response containing an inactive account and asserts the rendered
 * strings, and asserts that the screen is wired to these functions.
 */

export type AkahuAccountNeedingReauth = {
  id: string;
  name: string;
  status: string;
};

export type AkahuSyncResult = {
  ok?: boolean;
  complete?: boolean;
  checkpointAdvanced?: boolean;
  pagesFetched?: number;
  transactionsFetched?: number;
  reauthRequired?: boolean;
  accountsNeedingReauth?: AkahuAccountNeedingReauth[];
};

/** The title of the persistent reconnect banner. */
export const RECONNECT_BANNER_TITLE = 'Bank connection needs attention';

/**
 * The accounts that the persistent reconnect banner must show.
 *
 * A sync response only carries accounts when the provider reported one as
 * needing a reauth; a response without `reauthRequired` clears the banner.
 */
export function reauthAccountsFromSyncResult(
  result: AkahuSyncResult | undefined
): AkahuAccountNeedingReauth[] {
  if (!result || !result.reauthRequired) {
    return [];
  }
  return result.accountsNeedingReauth ?? [];
}

/**
 * One banner line per account, e.g.
 * "Airpoints Visa Platinum is inactive - reconnect to resume syncing."
 */
export function reauthBannerLine(account: AkahuAccountNeedingReauth): string {
  const status = (account.status ?? '').toLowerCase();
  return `${account.name} is ${status} - reconnect to resume syncing.`;
}

/**
 * The sync status label.
 *
 * A connection that needs a reconnect is reported before the incomplete-sync
 * case: the history is not missing because the window was cut short, it is
 * missing because the bank stopped sending data.
 */
export function syncOutcomeLabel(result: AkahuSyncResult | undefined, complete: string): string {
  if (result && result.reauthRequired) {
    const names = reauthAccountsFromSyncResult(result)
      .map((account) => account.name)
      .filter((name) => !!name);
    return names.length > 0
      ? `Reconnect ${names.join(', ')} - the bank connection is inactive`
      : 'Reconnect your bank account - the connection is inactive';
  }
  if (result && result.complete === false) {
    return 'Sync incomplete — some history may be missing';
  }
  return complete;
}
