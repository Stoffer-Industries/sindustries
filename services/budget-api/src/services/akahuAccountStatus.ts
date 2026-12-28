import type { AkahuAccount } from './akahuClient';

/**
 * Akahu reports a per-account connection `status` on `/v1/accounts`.
 *
 * A connection that is no longer ACTIVE keeps answering with its last known
 * snapshot: Akahu returns no new transactions, but the sync still completes
 * successfully. That is how the app could keep reporting "Sync complete"
 * indefinitely while the bank connection silently stopped updating.
 * Task c92b31a0 (AC1, AC3).
 *
 * Akahu's documented account statuses are ACTIVE, INACTIVE and PENDING.
 * PENDING means a consent is still in flight rather than a broken
 * connection, so it is not a reconnect case. Everything else that is not
 * ACTIVE is surfaced as "this account has to be reconnected".
 */
export type AkahuAccountNeedingReauth = {
  id: string;
  name: string;
  status: string;
};

const AKAHU_ACCOUNT_STATUS_ACTIVE = 'ACTIVE';
const AKAHU_ACCOUNT_STATUS_PENDING = 'PENDING';

/**
 * The accounts whose provider connection can no longer deliver data.
 * Accounts without a status are left alone: an absent status is unknown,
 * not evidence of a broken connection.
 */
export function accountsNeedingReauth(accounts: AkahuAccount[]): AkahuAccountNeedingReauth[] {
  const needingReauth: AkahuAccountNeedingReauth[] = [];

  for (const account of accounts) {
    const status = typeof account.status === 'string' ? account.status.trim().toUpperCase() : '';
    if (!status) continue;
    if (status === AKAHU_ACCOUNT_STATUS_ACTIVE || status === AKAHU_ACCOUNT_STATUS_PENDING) continue;

    needingReauth.push({
      id: account._id,
      name: account.name?.trim() || account._id,
      status
    });
  }

  return needingReauth;
}
