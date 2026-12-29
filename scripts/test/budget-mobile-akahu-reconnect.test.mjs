import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  RECONNECT_BANNER_TITLE,
  reauthAccountsFromSyncResult,
  reauthBannerLine,
  syncOutcomeLabel
} from '../../apps/budget-mobile/src/state/akahuReconnect.ts';

const DASHBOARD_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/screens/DashboardScreen.tsx', import.meta.url),
  'utf8'
);

/**
 * A sync response that carries an inactive account, exactly as
 * `POST /akahu/sync` returns it when the provider reports a link that needs a
 * reauth. Task `c92b31a0` AC2 needs this evidence to be producible on demand:
 * the live Akahu account is ACTIVE, so the reconnect prompt cannot be shown
 * against it.
 */
const INACTIVE_SYNC_RESPONSE = {
  ok: true,
  complete: true,
  reauthRequired: true,
  accountsNeedingReauth: [
    {
      id: 'acc_cmy6znz9k00i902i381ak2dar',
      name: 'Airpoints Visa Platinum',
      status: 'INACTIVE'
    }
  ]
};

test('an inactive account produces a reconnect status label, not "Sync complete"', () => {
  const label = syncOutcomeLabel(INACTIVE_SYNC_RESPONSE, 'Sync complete');

  assert.equal(label, 'Reconnect Airpoints Visa Platinum - the bank connection is inactive');
  assert.notEqual(label, 'Sync complete');
  assert.match(label, /^Reconnect /);
});

test('an inactive account produces the banner accounts the screen renders', () => {
  const accounts = reauthAccountsFromSyncResult(INACTIVE_SYNC_RESPONSE);

  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].name, 'Airpoints Visa Platinum');
  assert.equal(
    reauthBannerLine(accounts[0]),
    'Airpoints Visa Platinum is inactive - reconnect to resume syncing.'
  );
});

test('a healthy sync response keeps the clean label and shows no banner', () => {
  const healthy = { ok: true, complete: true, reauthRequired: false };

  assert.equal(syncOutcomeLabel(healthy, 'Sync complete'), 'Sync complete');
  assert.deepEqual(reauthAccountsFromSyncResult(healthy), []);
});

test('a reconnect with no named account still warns instead of claiming a clean sync', () => {
  const unnamed = { ok: true, complete: true, reauthRequired: true };

  assert.equal(
    syncOutcomeLabel(unnamed, 'Sync complete'),
    'Reconnect your bank account - the connection is inactive'
  );
  assert.deepEqual(reauthAccountsFromSyncResult(unnamed), []);
});

test('a missing sync result does not invent a reconnect', () => {
  assert.equal(syncOutcomeLabel(undefined, 'Sync complete'), 'Sync complete');
  assert.deepEqual(reauthAccountsFromSyncResult(undefined), []);
});

test('an incomplete sync is still reported as incomplete', () => {
  const incomplete = { ok: true, complete: false, reauthRequired: false };

  assert.equal(syncOutcomeLabel(incomplete, 'Sync complete'), 'Sync incomplete — some history may be missing');
});

test('the screen is wired to the tested decision logic', () => {
  // The logic under test must be the logic the screen runs, otherwise the
  // assertions above prove nothing about the app.
  assert.match(DASHBOARD_SOURCE, /from '\.\.\/state\/akahuReconnect'/);
  assert.match(DASHBOARD_SOURCE, /reauthAccountsFromSyncResult\(syncResult\)/);
  assert.match(DASHBOARD_SOURCE, /syncOutcomeLabel\(syncResult, 'Sync complete'\)/);
  assert.match(DASHBOARD_SOURCE, /\{reauthBannerLine\(account\)\}/);
  assert.match(DASHBOARD_SOURCE, /\{RECONNECT_BANNER_TITLE\}/);

  // The screen must not keep a private copy of the decision logic.
  assert.doesNotMatch(DASHBOARD_SOURCE, /function syncOutcomeLabel\(/);
  assert.doesNotMatch(
    DASHBOARD_SOURCE,
    /syncResult\?\.reauthRequired \? \(syncResult\.accountsNeedingReauth/
  );
});

test('the reconnect prompt is a persistent banner, not a transient status string', () => {
  // AC2 asks for a persistent prompt. The banner is rendered from the
  // `reauthAccounts` state (which survives until the next sync), not from the
  // transient `akahuStatus` string.
  assert.match(DASHBOARD_SOURCE, /reauthAccounts\.length > 0 \?/);
  assert.match(DASHBOARD_SOURCE, /styles\.reauthBanner/);
  assert.match(DASHBOARD_SOURCE, /label="Reconnect Akahu"/);
  assert.equal(RECONNECT_BANNER_TITLE, 'Bank connection needs attention');
});
