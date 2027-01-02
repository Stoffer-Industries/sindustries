# Budget Mobile App Spec

## Overview

Budget Mobile gives Tom an on-device view of Sindustries budget accounts, balances, alerts, and update status. During TestFlight testing the app must make it easy to confirm which EAS Update is installed.

## Flows

1. **Review account balances**
   - User opens the app and lands on Accounts.
   - The app shows account cards, a total balance panel, and demo balances when no session is active.
2. **Navigate budget sections**
   - User uses the bottom pill tab bar to switch between Accounts, Spend, and Alerts.
3. **Inspect build/update status**
   - User taps the header `more` button on Accounts.
   - The app opens Settings.
   - Settings shows the current update ID, short update ID, runtime version, EAS channel, update creation timestamp, whether updates are enabled, and whether the launch is embedded or OTA.
   - User can tap **Check for updates** to ask Expo Updates whether a compatible OTA update is available.
4. **Sync Akahu transactions**
   - User taps **Sync now**, or links Akahu for the first time.
   - The app calls `POST /api/v1/akahu/sync` and reads the response's completeness fields.
   - When the response names accounts that need a reconnect, the app shows a persistent **Bank connection needs attention** panel naming each account and a **Reconnect Akahu** action, instead of only showing a status line. The panel stays until a later sync reports no account that needs a reconnect.
5. **Link Akahu**
   - User taps **Link Akahu** on Accounts.
   - The app calls `GET /api/v1/akahu/authorize-url` and follows the mode it gets back: the OAuth browser flow, or the personal-mode path below.

## Linking Akahu

The app asks the API which link mode applies before it opens anything. `GET /api/v1/akahu/authorize-url` answers with one of two shapes:

- `{ authorizeUrl, mode: 'oauth' }` — the multi-user OAuth flow. The app opens `authorizeUrl` in the system browser, the user consents, and the app exchanges the returned code with `POST /api/v1/akahu/exchange`.
- `{ mode: 'personal' }` — **no `authorizeUrl`**. The service is configured with a scoped personal-mode credential for this one user (the credential model is in `docs/systems/budget-api.md`). There is nothing to authorize, so the app must not open the OAuth browser: a consent flow would send the user into a consent screen for an account the service will not use.

### The personal-mode link path

When the API answers `mode: 'personal'`:

- The app does not open a browser and does not call `POST /api/v1/akahu/exchange`.
- The app shows `Syncing personal Akahu...` and calls `POST /api/v1/akahu/sync`. That route links the scoped token to the signed-in user and returns the same completeness fields as any other sync.
- The status line then shows the sync outcome: `Personal Akahu synced` on a complete sync, or the standard `Sync incomplete — some history may be missing` when the window was not traversed to the end.
- A failed sync is reported as it is for any other sync: the status is cleared and the alert names the failure.

Personal mode applies to the one configured user only. Every other user gets the OAuth shape from `authorize-url`, and a session user whose email is not the configured one is never served the personal credential. When the service has no personal credential configured, `authorize-url` answers with the OAuth shape and the link flow is unchanged.

## Sync completeness

The sync route reports whether the requested window was covered in full. The app must not claim a complete sync when the response says otherwise.

- `complete: true` — the window was traversed to the end. The app shows `Sync complete` (or `Akahu linked and synced` after a first-time link).
- `complete: false` — the window was only partially traversed, so some history may be missing. The app shows `Sync incomplete — some history may be missing` instead of `Sync complete`.
- A failed sync is reported as before: the status is cleared and an alert names the failure.
- `AKAHU_TIMEOUT` and `AKAHU_CANCELLED` are distinct failures. A timeout means the provider exceeded the sync budget and no checkpoint was advanced; a cancellation means the request was abandoned. Both leave the checkpoint unchanged, so the next sync retries the same window.

## Screens

### Accounts

- Header title: `Accounts`.
- Header subtitle shows either signed-in email or demo-state copy.
- Header `more` button opens Settings.
- A compact build/update banner appears above the navigator and remains visible while moving between screens.
- Selecting an account opens an inline editor for that account's balance alert.
- The alert's threshold amount accepts a negative value (for example `-500.00`), so a credit-card account — which carries a naturally negative balance — can be alerted on a "less than -$500" condition. Zero and empty input remain invalid.
- The amount field carries an explicit **sign control** next to it. Sign entry does not depend on the OS keyboard: a tap on the control puts a leading `-` in the field (or removes it), so a negative threshold is reachable on every platform and on every keyboard layout. The sign control reflects the current sign, is labelled for screen readers, and a bare sign is still invalid input until digits are entered.
- A signed-in account's inline editor carries a **Remove account** action (alongside **Remove balance alert**). It asks for confirmation, then calls `DELETE /cards/:cardId` for the selected card and reloads the account list. The removal is permanent and takes the account's transactions with it; it does not close the account at the bank.
- Demo accounts (the unsigned-in placeholder balances) carry no **Remove account** action.

### Settings

- Shows TestFlight/EAS Update metadata needed to verify OTA delivery from `main`.
- Shows `dev build / embedded` or `dev build` when Expo Updates has no update ID in local development.
- Provides a manual update check action for TestFlight/debug validation.

### Spend

- The weekly bar chart shows the trailing four calendar weeks (Monday-based), oldest week first.
- Every bar is computed from the transactions that actually happened in that week, bucketed on the transaction's own `occurredAt` date and grouped per category. No bar is a slice of, or a scaled copy of, another bar's totals.
- Each bar is labelled with its real week-start date (for example `4 Jan`) so the weeks on screen can be checked against the transactions behind them.
- A week with no spending is an empty bar with a muted baseline marker and a muted label: a real "nothing spent" week, not a bar that failed to render.
- A week with spending in only one category shows that category's segment.
- Only spend counts: credits (payroll, refunds received) never appear in the chart.
- The headline total and the category breakdown below the chart cover the same trailing four weeks, so the headline never describes a different period from the chart above it.
- What counts as spend comes from the API's `direction` field (`debit` is spend, `credit` is money in), never from the sign of `amountCents`. The API stores `amountCents` as a magnitude, so a sign test rejects every live transaction and empties the whole tab. The decision lives in one module (`src/state/transactionAmount.ts`) and every spend filter, income marker and displayed amount in the app uses it.
- A spend is displayed with a leading minus and an expense marker, and a credit is displayed as income, whichever way the underlying amount was stored. The transaction detail sheet carries the same signed amount as the row that opened it, so a spend reads as a negative amount there too (the sheet shows the amount alone, without the row's colour marker).

## Launch diagnostics

- When a launch ends in a JavaScript fatal error, expo-updates aborts the app before anything renders. The text of that failure only exists in the log store expo-updates keeps on the device.
- The recovery root is registered synchronously before SecureStore, expo-updates, navigation, or the app module is evaluated. It renders a visible checking screen first, then loads the launch bootstrap. When the bootstrap finds an error, it shows the recorded error instead of the app. When the log is unavailable or the bootstrap fails, it stays on a visible recovery screen with the failure detail instead of falling through to the crashing app.
- The expo-updates log entry holds the error message but not the JavaScript frames: the logged text is built from the error description, not from `userInfo`, and the entry's own `stacktrace` field is expo-updates' native logger frames. The launch bootstrap therefore installs a global error handler that captures the JavaScript stack before the app module is evaluated, and persists it before the error is handed on, because the abort takes any write that is still in flight with it.
- The diagnostic screen shows the error message, the JavaScript stack when the app managed to capture it, the native stack expo-updates' own logger recorded, when it happened and which update was running. The text is selectable so it can be copied. When no JavaScript stack was captured, the screen says so instead of showing the native frames under the JavaScript heading.
- The bootstrap only installs that handler when the runtime has a global error handler to hand the error on to, and it never swallows what that handler does. Without a previous handler a wrapper would replace the abort with a swallowed error, so the bootstrap leaves the runtime's own handling alone and the diagnostic falls back to the message expo-updates logged.
- **Try the app anyway** dismisses the diagnostic: it marks the fatal as shown and clears the persisted fatal error and its JavaScript stack before it loads the deferred app module, so the same fatal does not take over the next launch. The cleanup is best effort and is cut off after two seconds, so a keychain that never answers cannot keep the user on the recovery screen. The recovery update never loads the app automatically after a missing log entry or bootstrap failure.
- When the app's own global error handler captured a JavaScript fatal that expo-updates never logged, that capture is the record: it is shown with its own message and stack instead of being dropped behind an older, already dismissed failure. expo-updates writes its log entry from an asynchronous queue, so that write can lose the race with the abort, while the app's capture is written before the error is handed on.
- The diagnostic takes over the launch for the newest causal JavaScript fatal less than a day old, including a fatal from the update that a newly downloaded recovery update replaced. expo-updates can append a later `No launchable updates found in database` JSRuntimeError while its recovery pipeline fails; that aftermath entry is skipped whenever the store holds a causal fatal, and remains visible only when the store holds no causal JavaScript fatal at all. The causal and the aftermath do not have to be close together: the window is the same day-long bound the age gate and the log lookback already use, because on the device the real gap between them was about 68 minutes and a five-minute window made the diagnostic render the aftermath again. The update ID is evidence shown on the screen, not a filter: recovery updates necessarily have a different ID from the failed update. An error more than a day old and an error the user has already dismissed do not block the launch.
- The diagnostic screen also shows its own evidence: how many log entries were read, how many of them were JavaScript fatals, whether the causal entry or the aftermath fallback was picked, and which source the shown record came from (the expo-updates log store, the persisted keychain copy, or the app's own JavaScript capture), with the timestamp of the selected failure.
- When a fatal record exists but is not shown, the recovery screen says which case it is: no fatal entry was available at all, an entry was available but was already shown and dismissed, an entry was available but is older than the day-long window, or an entry was available but carried no message. The single "no JavaScript fatal entry was available" sentence used to cover all of them, so a screen that came back unchanged could not be read.
- The diagnostic never changes what the app does once it starts.

## E2E coverage

No automated E2E coverage is currently defined for Budget Mobile. TestFlight install, Apple signing, and EAS Update delivery require Expo/Apple credentials plus a physical iPhone, so this task is covered by TypeScript validation and manual TestFlight/EAS verification.

The balance-alert threshold has a deterministic layer that does not need a device: `scripts/test/budget-mobile-balance-alert-threshold.test.mjs` covers negative-amount parsing and the sign control's behaviour, and runs in the merge gate. The on-device half — tapping the sign control and saving a negative threshold on a real iPhone — stays a manual TestFlight verification, because it needs a physical device.

## Identity and API

- The app uses Clerk hosted authentication for sign-in and sign-out; the active Clerk session is stored with Expo Secure Store.
- Authenticated requests send the current Clerk bearer token to the cloud budget API.
- The default API origin is https://budget-api.sindustries.co.nz/api/v1; local and staging builds may override it with EXPO_PUBLIC_API_BASE_URL.
- The budget API verifies Clerk tokens server-side and links the verified Clerk subject to the existing budget user by verified email on first sign-in.
- The development-only email login route is not used by the mobile app.
