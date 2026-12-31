# Budget API

## Architecture and ownership

`services/budget-api` owns the Sindustries budget domain: the user's linked cards, their balances, the transactions synced from the Akahu provider, the per-card monthly budgets, the category assignment on each transaction, and the spend alerts derived from them. It is the only service that talks to Akahu. `apps/budget-mobile` is the consumer; nothing else reads the budget tables.

Akahu is a third-party bank-aggregation provider. The API is the boundary between that provider and the product: provider credentials stay in the service, the mobile app never sees an Akahu access token, and the provider's paging, retry and deadline rules are enforced in one place (`src/services/akahuClient.ts`).

## The Akahu provider contract

**Paging.** Akahu pages `GET /v1/transactions` at a fixed 100 rows per page. The continuation token is `cursor.next`, which is `null` on the final page. Two rules follow from the provider's contract and are enforced by the client:

- `start` and `end` must be repeated on **every** page of a traversal.
- A `null` cursor is never sent back to the provider — Akahu errors on it. `cursor.next === null` is the only completion signal.

**Deadlines.** Every provider call is bounded by a per-call deadline (10 s default, `AKAHU_PER_CALL_TIMEOUT_MS`) that covers both the header response and the body read, and a provider-I/O deadline (20 s default, `AKAHU_SYNC_BUDGET_MS`) shared by every provider call and pagination round of one request. It does not include the later database categorisation/write phase. The deadline is measured on a monotonic clock, so a wall-clock adjustment cannot extend an in-flight budget. A single call's deadline is clamped to whatever remains of the provider-I/O budget.

**Retries.** Retry policy is scoped by call kind, not by convention:

| Kind | Calls | Retried on |
|---|---|---|
| `read` | `/v1/accounts`, `/v1/transactions`, `/v1/transactions/pending` | `429`, `502`, `503`, `504`, network and timeout errors |
| `write` | `POST /oauth.akahu.nz/token`, `POST /v1/refresh` | never |

Authorization codes are single-use, so a retried token exchange fails; a retried refresh deepens provider throttling. The write paths are therefore excluded by construction. A read retry is bounded by both the attempt cap (4) and the remaining whole-sync budget.

**Cancellation.** A request-scoped `AbortSignal` is derived from the HTTP response's `close` event, so a client disconnect stops provider work instead of leaving it running until the deadline. A cancellation is reported as `AKAHU_CANCELLED` and a deadline overrun as `AKAHU_TIMEOUT` — the two are distinguishable, and neither is reported as a provider HTTP error.

**Error contract.** A provider HTTP failure surfaces as `400 BAD_REQUEST` with a message. A network transport failure surfaces as `502 AKAHU_NETWORK`. A deadline overrun or a client disconnect surfaces as `400` with the code `AKAHU_TIMEOUT` or `AKAHU_CANCELLED`. A **partial traversal is not an error**: it is a `200` with `complete: false`.

## Personal App mode (no OAuth)

An Akahu Personal App does not use OAuth. It authenticates with an App ID Token plus one long-lived scoped User Access Token, and that token is scoped to a single Akahu account. A one-user deployment cannot run a browser consent flow, so the budget API accepts that credential directly.

**Credential model.** Personal mode is two service environment variables, and both must be set for it to be active:

| Variable | Meaning |
|---|---|
| `AKAHU_PERSONAL_USER_ACCESS_TOKEN` | The scoped user access token. Long-lived and rotated out of band. It never leaves the service, and the mobile app never sees it. |
| `AKAHU_PERSONAL_USER_EMAIL` | The one budget user the token is allowed to serve. |

- The token is matched to a user **by email alone**. The session user's `User.email` is compared case-insensitively with `AKAHU_PERSONAL_USER_EMAIL`. There is deliberately no user-id match: no provisioning path carries a user id, so an id match could never be configured in a deployed environment and would silently bypass the email allowlist.
- Personal mode is per-user, not tenant-wide. Only the session user whose email matches is served by the token; every other user keeps their own OAuth-linked `AkahuConnection`.
- The token is never a fallback for an unlinked user. A session user whose email does not match gets `401 UNAUTHORIZED`, **no** `AkahuConnection` row is written, and no provider call is made.
- The connection is auto-linked. A personal-mode sync writes the token into the user's own `AkahuConnection` row (encrypted at rest, like any other connection), so the checkpoint, the incremental window and the backfill behave as they do for an OAuth-linked user.

**Where the credential lives.** Personal mode is a budget-api service credential, not a platform-provisioned secret. The platform provisioner carries the OAuth names only: `PLATFORM_BUDGET_API_AKAHU_PERSONAL_USER_ACCESS_TOKEN` and `PLATFORM_BUDGET_API_AKAHU_PERSONAL_USER_EMAIL` are deliberately **not** in `PLATFORM_SECRET_NAMES`, so shipping this code needs no new production secret and the `fly.production-platform-app-secrets` gate stays green. On the consolidated platform app the two values are **app-level secrets** (`AKAHU_PERSONAL_USER_ACCESS_TOKEN` and `AKAHU_PERSONAL_USER_EMAIL`, set on the app with `fly secrets set`), not `PLATFORM_*` names: the platform does not own them and does not scope them to the budget-api child, so the platform's other children inherit them from the app environment too. They are useless to those services, which never read them. In local development the two values come from `services/budget-api/.env`. Enabling personal mode in a deployed environment is therefore an operator action on the app, not a platform provisioning change.

**Route contract.** Personal mode changes two routes:

- `GET /api/v1/akahu/authorize-url` returns `{ mode: 'personal' }` with **no** `authorizeUrl` when the session user is the configured personal user. The caller must not open a browser in that case — there is nothing to authorize. For every other user the route is unchanged and returns `{ authorizeUrl, mode: 'oauth' }`.
- `POST /api/v1/akahu/sync` resolves the provider token in this order:
  1. **Personal mode first.** When the session user is the configured personal user, the personal token wins — deliberately, even over an existing OAuth connection, so the app cannot silently sync a different account.
  2. **The OAuth-linked connection.** For every other user, the token from that user's own `AkahuConnection` row.
  3. **The development shortcut.** When there is no connection at all and `NODE_ENV === 'development'`, `AKAHU_DEV_USER_ACCESS_TOKEN` is used and the connection is auto-linked. This env var is ignored in any other environment; it is a development-only shortcut, not a tenant-wide fallback.

  If nothing resolves, the route returns `401 UNAUTHORIZED` (`Akahu not linked for this user`). In personal mode the token is written into the `AkahuConnection` row as part of the sync, so the checkpoint advances on the same terms as for an OAuth-linked user.

## The completeness invariant

`POST /api/v1/akahu/sync` traverses the requested window to exhaustion before it advances the checkpoint.

- `AkahuConnection.lastSyncedAt` advances **only** when the traversal ended with `cursor.next === null` and the page cap was not hit. It is the watermark of the last **complete** sync, not the time of the last attempt.
- A partial traversal leaves the checkpoint unchanged, so the next sync re-requests the same window. Re-requesting is safe because the upsert is idempotent by `providerTransactionId`.
- The interactive sync page cap is 5 pages (≈500 rows at 100 rows per page), bounding its serial categorisation/write phase. The operator backfill retains a 50-page cap. A capped window is reported incomplete, never as success.
- A repeated cursor stops the traversal and is reported incomplete. It is never treated as the end of the window.

The response carries the outcome explicitly:

```json
{
  "ok": true,
  "complete": true,
  "checkpointAdvanced": true,
  "pagesFetched": 3,
  "transactionsFetched": 250
}
```

`complete: false` means some history may be missing. The mobile app must not present a partial sync as complete.

### Why the invariant exists

Before this contract, the client fetched only the first page of a window and the route then advanced the checkpoint unconditionally. Any window with more than 100 settled transactions was truncated silently — no error, no log, no signal to the caller — and the omitted rows fell outside every future overlap window, so they were never requested again. A measured 60-day/250-row user lost 150 rows permanently. The invariant is what makes "the rows you can see are all the rows in the window" a property the service enforces rather than an assumption.

## The backfill

A bounded backfill repairs history that the pre-fix sync truncated. It is an operator script, not an endpoint — a data-repair operation over financial records should be run deliberately, and it should not add an administrative surface with its own auth and audit burden.

```bash
cd services/budget-api
# 1. Always start with a dry run. It writes nothing at all.
npx tsx scripts/akahu-backfill.ts --user <uuid> --start 2026-01-15 --end 2026-03-01 --dry-run
# 2. Apply once the dry run's row count looks right.
npx tsx scripts/akahu-backfill.ts --user <uuid> --start 2026-01-15 --end 2026-03-01
```

The access token is read from the encrypted `AkahuConnection` row. It is never an argument and never printed.

**Rules the script enforces:**

- The window must sit inside the provider's own historical allowance, read from `access_granted_at` on `GET /v1/me`. The allowance is always read. `--max-lookback-days` can only narrow that provider bound, never widen it. A window outside the effective bound is refused **before** any transaction page is requested.
- If the provider does not report `access_granted_at`, the script refuses unless an explicit `--max-lookback-days` bound is supplied. That required override is recorded as `allowance.source = 'override-required'`; the script never falls back to a default number.
- `--dry-run` counts rows and writes nothing: no transaction upserts and no run record.
- Apply mode pages the whole window, upserts by `providerTransactionId`, and records the run in `AkahuBackfillRun`. A second run over the same window creates no duplicates and updates the same run record's counters.
- The backfill never deletes a settled row and never touches `lastSyncedAt`. The checkpoint is the sync watermark, not a backfill artefact.
- The backfill runs under the same per-call and whole-sync budgets as a normal sync, so it can fail part-way and be re-run safely. A part-way failure still records a run with status `partial`, and the pages already fetched are upserted.

**Run record.** `AkahuBackfillRun` records the user, the window, the mode, the status (`completed` | `partial` | `failed`), the pages fetched, the rows seen and the rows upserted (`created + updated`). The CLI result uses the same `rowsUpserted` definition and also reports `rowsUpdated` separately. It is written by the same code path that performs the backfill, so there is no second source of truth.

## Akahu account migrations

Reconnecting an Akahu account that had gone INACTIVE makes Akahu issue a **new provider account id** for the same physical account. The live account carries `_migrated`, naming the id it replaced, and the provider re-serves the whole transaction history under the new id with **new** provider transaction ids. Two rules follow, and both are enforced in `src/services/akahuIngest.ts` and `src/services/akahuMigration.ts`.

- **One card per physical account.** `LinkedCard` is unique on `(provider, providerCardId)`, and the new id is a different id, so treating the account as new would create a second card row for the same account — two cards, two balances, and a user-visible duplicate. `ensureAkahuCards` reads `_migrated` and **re-points** the pre-migration row at the new id instead. The row keeps its identity: its `id` is what the transactions, balance snapshots, monthly budget and balance alert config already point at, so re-pointing preserves the history instead of orphaning it.
- **Content dedup at the migration boundary.** The re-served history carries new provider transaction ids, so the idempotency key (`providerTransactionId`) cannot see that those rows are already stored. For a migration-scoped card, a transaction at or before the migration boundary that matches a stored transaction by `(occurredAt, merchant, amountCents, direction)` is recognised as the same transaction. The stored row is then **re-keyed** onto the provider's new transaction id rather than written a second time, so every later sync finds it by the idempotency key alone. Transactions after the boundary are new activity and are always written.

  The match is counted, not a set: N stored rows match N incoming rows, and the N+1st is recognised as new. Two genuinely distinct transactions can share a content key (same minute, merchant, amount and direction), and folding the second into the first would lose it.

  The boundary is the instant the migration was **detected**, and it is persisted on the card row (`LinkedCard.providerCardMigratedAt`) rather than recomputed per sync, so it does not drift forward. The marker lives on the row because the re-point overwrites the id the predecessor was found by: without `LinkedCard.providerCardMigratedFrom` / `providerCardMigratedAt` the next sync cannot tell that the card was migrated, the content rule stops applying, and the re-served history comes back a sync later. The re-pointed card therefore stays migration-scoped for every later sync.

  What the boundary does **not** cover: the provider migrated at some point *before* the sync that noticed it, so genuine activity that occurred between the provider's migration and the detection is also content-checked. It is only dropped if a stored transaction matches its content exactly and the one-for-one count above is already exhausted.

**Duplicate rows created before the fix.** A sync that ran before the re-pointing rule existed left two card rows and a doubled transaction window. The next sync folds that duplicate row into the pre-migration row: the duplicate's transactions are moved across, the ones that are content-duplicates of the survivor are dropped, and the duplicate's **balance snapshots** are moved across too — they belong to the same physical account, so they are re-pointed at the survivor rather than cascading away with the row. The duplicate card row is then deleted, and its `onDelete: Cascade` relations take its remaining rows with it.

**One-off repair.** `services/budget-api/scripts/repair-akahu-migrated-cards.ts` repairs the rows that already exist, for the incident and any others like it. It finds the pairs from the provider (`_migrated` on the live account), not from a guess about display names. It writes nothing without `--apply`, and prints the before/after row counts it read from the database, so the run can be verified by querying the same rows afterwards. The repair sets the same migration marker as the ingest path, so a repaired card stays migration-scoped on the next sync, and it refreshes the survivor's balance from the provider's live account — the pre-migration row was frozen at its last sync, and the repair does not run a sync, so without that the repaired card would show a stale balance until the next one.

```bash
# 1. Always start with a dry run. It writes nothing at all.
npx tsx scripts/repair-akahu-migrated-cards.ts --user tom@example.co.nz

# 2. Apply once the dry run's plan looks right.
npx tsx scripts/repair-akahu-migrated-cards.ts --user tom@example.co.nz --apply
```

**Removing an account.** `DELETE /api/v1/cards/:cardId` lets a user remove a card row themselves. The route is ownership-checked like the other card routes (an unknown card and someone else's card both answer `404`), and it relies on the existing cascade relations — `Transaction`, `AccountBalanceSnapshot`, `CardMonthlyBudget` and `BalanceAlertConfig` all cascade from `LinkedCard` — so no extra cascade logic is needed.

## Data ownership

| Entity | Owner | Notes |
|---|---|---|
| `AkahuConnection` | `services/budget-api` | Access token encrypted at rest (AES-256-GCM, `src/lib/secretBox.ts`). |
| `LinkedCard` | `services/budget-api` | Provider accounts, upserted as `provider='akahu'`. `providerCardMigratedFrom` / `providerCardMigratedAt` mark a row that was re-pointed across a provider account migration, and keep it migration-scoped for every later sync. |
| `Transaction` | `services/budget-api` | Keyed by the unique `providerTransactionId` (`akahu:<provider _id>`), which is what makes the sync and the backfill idempotent. |
| `AccountBalanceSnapshot` | `services/budget-api` | Written by a sync, never by a backfill. |
| `AkahuBackfillRun` | `services/budget-api` | The backfill's audit trail. |
| `CardMonthlyBudget`, `CategorizationFeedback`, `NotificationEvent` | `services/budget-api` | Budgets, user category corrections, and alerts. |

## Operational surface

- **Health**: `GET /api/v1/health`.
- **Sync**: `POST /api/v1/akahu/sync` — the user-facing entry point. Behind `requireSession`. Resolves the provider token from personal mode, then the OAuth-linked connection, then the development-only shortcut (see *Personal App mode*).
- **Link**: `POST /api/v1/akahu/exchange` — exchanges the authorization code. The code is single-use and is never retried.
- **Link mode**: `GET /api/v1/akahu/authorize-url` — returns `{ authorizeUrl, mode: 'oauth' }`, or `{ mode: 'personal' }` with no `authorizeUrl` when the session user is the configured personal-mode user (see *Personal App mode*).
- **Backfill**: `services/budget-api/scripts/akahu-backfill.ts` — operator-only, script-only, no route.
- **Migration repair**: `services/budget-api/scripts/repair-akahu-migrated-cards.ts` — operator-only, script-only, no route. Dry run unless `--apply`.
- **Remove account**: `DELETE /api/v1/cards/:cardId` — ownership-checked; cascades to the card's transactions, balance snapshots, monthly budget and balance alert config.

### Failure modes

| Symptom | Meaning | Action |
|---|---|---|
| `AKAHU_TIMEOUT` on a sync | The per-call or whole-sync deadline was exceeded. | The checkpoint did not advance. The next sync retries the same window. If it persists, the provider is slower than the budget — raise `AKAHU_SYNC_BUDGET_MS`. |
| `AKAHU_CANCELLED` on a sync | The client disconnected. | Not a provider fault; the checkpoint did not advance. |
| `AKAHU_NETWORK` on a sync | Akahu did not return an HTTP response after the bounded read retries. | Treat as a transient upstream failure and retry later. |
| `complete: false` on a `200` | The window was only partially traversed (page cap, repeated cursor, or a later page failed). | The checkpoint did not advance. Re-run the sync; if the window is legitimately large, use the backfill. |
| `400 BAD_REQUEST` from a sync | A provider HTTP failure that is not retryable (`400`, `401`, `403`) or a non-`AKAHU_*` error. | `401` usually means the connection needs re-linking via OAuth. |
| `401 UNAUTHORIZED` from a sync with personal mode configured | The session user's email does not match `AKAHU_PERSONAL_USER_EMAIL`. | Expected for every user but the configured one. The personal token is never a fallback: link that user through OAuth, or change the configured email. |
| Backfill refuses a window | The window is outside the provider's historical allowance. | Narrow the window, or supply an explicit `--max-lookback-days` if the provider does not report `access_granted_at`. |

## Inactive bank connections

Akahu reports a per-account connection `status` on `/v1/accounts`. A connection that is not `ACTIVE` keeps answering with its last known snapshot: the provider returns no new transactions, but the request succeeds. The sync therefore used to report `complete: true` while the account silently stopped updating, and the app showed "Sync complete" for ever. Two rules follow, both enforced in `src/services/akahuAccountStatus.ts` and `src/routes/akahu.ts`.

- **A sync names the accounts that need a reconnect.** `POST /api/v1/akahu/sync` answers with `reauthRequired: boolean` and `accountsNeedingReauth: [{ id, name, status }]`. An account needs a reconnect when its status is present and is neither `ACTIVE` nor `PENDING` (`PENDING` is a consent still in flight, not a broken connection). An account with no status is left alone: an absent status is unknown, not evidence of a broken connection.
- **A sync that needs a reconnect is not a clean sync.** `complete` becomes `false` when `reauthRequired` is set, so a caller cannot read "Sync complete" off a connection that cannot deliver data. `complete: false` then means one of two things — the window was not traversed to the end, or an account has to be reconnected — and the two are told apart by `reauthRequired`.
- **The checkpoint does not advance while a connection is inactive.** `AkahuConnection.lastSyncedAt` stays where it was, so the next sync re-requests the same window and the transactions accrued during the outage are picked up once the user reconnects. Advancing it would permanently skip the gap the user is about to care about.
- **The mobile app owns the user-facing half.** It shows a persistent panel naming the accounts that need a reconnect and a **Reconnect Akahu** action, rather than a transient status string. The provider contract stays in the service: the app never sees an Akahu access token.

## Related documents

- `docs/specs/budget-akahu.md` — the product spec and provider contract.
- `docs/specs/budget-akahu-pagination-deadlines-tech-design.md` — the design behind the completeness invariant, the budgets and the backfill.
- `docs/systems/budget-mobile-distribution.md` — how the mobile app is distributed.
