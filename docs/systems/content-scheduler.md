# Content Scheduler

**Status:** Live (calendar view + event-driven auto-post shipped)
**Last updated:** 2026-12-16 (Clerk bearer cutover, task `7f3ba2e1`)
**Owner:** Rowan (engineering) · Tom (product)
**Repos:** `Stoffer-Industries/sindustries`
**Related PRs:**
- [PR #213](https://github.com/Stoffer-Industries/sindustries/pull/213) — original Content Scheduler tab + backend (task 115e8d89)
- [PR #257](https://github.com/Stoffer-Industries/sindustries/pull/257) — 10-day calendar view (task 95e65d06)
- [PR #245](https://github.com/Stoffer-Industries/sindustries/pull/245) — event-driven auto-post (task ac74e9bb)
- [PR #509](https://github.com/Stoffer-Industries/sindustries/pull/509) — extraction into the dedicated Content Scheduler API (task 94d5e4fc)

**Related tasks:** `115e8d89` (initial tab), `95e65d06` (calendar view), `ac74e9bb` (auto-post), `94d5e4fc` (service extraction), `2850c5ac` (cloud staging validation)
**Related tech designs:**
- [Tab + backend](../specs/content-scheduler-tab-tech-design.md)
- [Calendar view](../specs/content-scheduler-calendar-view-2026-07-16-tech-design.md)
- [Auto-post](../specs/content-scheduler-auto-post-2026-07-16-tech-design.md)
- [Service extraction](../specs/content-scheduler-service-extraction-tech-design.md)
- [Clerk login](../specs/content-scheduler-clerk-auth-tech-design.md) — the browser bearer cutover (task `7f3ba2e1`, PR #1241)

---

## What this is

The Content Scheduler is the Mission Control tab that lets Tom queue tweet copy, schedule it to specific days, and publish to X without leaving the shell. The primary view is a 10-day forward calendar (today through today + 9) in `Pacific/Auckland`. Each day is a column; approved, queued, and published items appear as cards on their scheduled day. Items without a `scheduledFor` in the window land in an Unscheduled overflow area. Tom drags cards between day columns to reschedule; published cards are read-only and each day column enforces a hard "max three published posts per day" rule with an inline error if violated.

Manual publish is still available. Auto-publish of approved items whose `scheduledFor` has arrived is an **event-driven** delayed-job trigger with no polling loop — see [§ Auto-post](#auto-post-event-driven-delayed-jobs) below.

---

## Architecture and ownership

### Code

- `apps/mission-control/src/tabs/ContentSchedulerTab.jsx` — UI. Composer at the top, 10-day calendar grid below, "Unscheduled" overflow section after the grid, day-status banner at the bottom. Adds a 10s `setInterval` to refresh `listItems` + `getTodayStatus` while the tab is mounted (AC6).
- `apps/mission-control/src/tabs/contentSchedulerCalendar.js` — pure helpers: `buildCalendarDays`, `getAucklandDayKey`, `getAucklandTimeOfDay`, `zonedDateTimeToIso` (handles NZST/NZDT offset + DST start), `rescheduleIsoForDay`, `groupItemsForCalendar`, `dayDropBlocked`.
- `apps/mission-control/src/contentSchedulerApi.js` — Mission Control API client (list/create/update/approve/unapprove/publish/remove/reorder + today-status).
- `apps/mission-control/src/styles/components.css` — calendar grid CSS (10-column flex grid, `Unscheduled` panel, drop-target outline).
- `services/content-scheduler-api/src/routes/contentScheduler.ts` — Express routes mounted under `/api/v1`.
- `services/content-scheduler-api/src/routes/contentSchedulerPublish.ts` — publish guard and X client implementations.
- `services/content-scheduler-api/src/routes/contentSchedulerPublishService.ts` — shared manual/automatic publish service.
- `services/content-scheduler-api/src/routes/contentSchedulerJobs*.ts` — in-process development and BullMQ production scheduling adapters.
- `services/content-scheduler-api/src/routes/autoPostReconciliation.ts` — bounded, idempotent queue/database reconciliation.
- `services/content-scheduler-api/src/routes/contentSchedulerAutoPost.ts` — diagnostics and manual reconciliation endpoints.
- `services/content-scheduler-api/src/workers/autoPostWorker.ts` — queue job processor.
- `services/content-scheduler-api/src/workers/autoPostWorkerMain.ts` — worker entrypoint (`content-scheduler:worker`), run as a child process of the consolidated staging platform.
- `services/content-scheduler-api/prisma/schema.prisma` — Content Scheduler-owned schema.
- `apps/mission-control/SPEC.md` — Mission Control behavioural contract (Flow 7).

### Service boundary

The backend was extracted from Tasks API by task `94d5e4fc` and now runs from `services/content-scheduler-api`. It owns its Prisma schema, HTTP routes, authentication boundary, queue adapter, and publishing integration. No Tasks API compatibility proxy exists. Mission Control calls the dedicated service directly; the browser never holds X credentials.

**The browser credential for this service is a bearer token, never a cookie.** Mission Control sends the shared Sindustries Clerk session JWT as `Authorization: Bearer <token>` on every scheduler request, and the API resolves the principal before any route handler or Prisma query runs. Machine callers keep their own route-specific secrets and their service-principal path; a Clerk user token is never accepted on a service-only route. The browser-visible surface of this service is documented in the [API surface](#api-surface) section below, and the shell-side topology in `docs/systems/mission-control.md`.

In cloud staging both run inside the ONE Fly app `sindustries-platform-staging` (task `219fb673`): the HTTP API is a child process on `127.0.0.1:4003` behind the in-container nginx router, and the worker is a queue-bound child process with no HTTP listener (`infra/cloud/platform/platform-services.mjs`). Both read the same Content Scheduler database schema and the same `content-scheduler-auto-post` BullMQ queue — the API enqueues, the worker consumes — but they now share fate with the rest of the platform rather than deploying and scaling independently: one Machine, so a deploy restarts both and `fly releases rollback` is app-wide. The per-service staging apps named in earlier revisions of this document were destroyed in the 2026-11-07 cutover and are not recreated; `infra/cloud/scripts/tests/retired-staging-apps.test.sh` fails the build if an operator surface references one.

---

## Data model

### `ContentSchedulerItem` (Prisma)

| Field | Type | Notes |
|---|---|---|
| `id` | UUID PK | server-assigned |
| `body` | `VarChar(1000)` | tweet copy; max 1000 chars |
| `source` | `ContentSchedulerSource` | `ops_notes` \| `cto_craft` \| `manual` \| `other` |
| `sourceRef` | `String?` | optional URL/reference back to the source signal |
| `status` | `ContentSchedulerItemStatus` | `draft` \| `queued` \| `approved` \| `published` \| `removed` |
| `scheduledFor` | `DateTime?` | optional ISO timestamp; drives calendar placement and auto-post |
| `position` | `Int` | ascending sort within `queued` items (manual reorder) |
| `approvedAt` | `DateTime?` | set when explicit approval recorded; required before publish |
| `approvedBy` | `String?` | actor name (currently `Tom`) |
| `publishedAt` | `DateTime?` | server timestamp on successful publish |
| `publishedUrl` | `String?` | X post URL returned by publish integration |
| `publishError` | `String?` | last publish failure reason; surfaced in UI and on item |
| `autoPostJobId` | `String?` | provider job id; null when no job is queued |
| `autoPostScheduleVersion` | `Int @default(0)` | monotonic; worker's stale-job defense |
| `autoPostScheduledAt` | `DateTime?` | `scheduledFor` at enqueue time |
| `autoPostLastEnqueuedAt` | `DateTime?` | operational timestamp |
| `createdAt`, `updatedAt` | `DateTime` | Prisma `@default(now())` / `@updatedAt` |
| `removedAt` | `DateTime?` | soft-delete marker |

Indexes: `(status, position)`, `(status, scheduledFor)`, `(status, publishedAt)`.

Terminal statuses: `published`, `removed`. Items in `removed` are kept in the table for audit and are not returned by the default `GET /items` listing.

The `autoPost*` fields landed in migration `20260717000000_add_content_scheduler_auto_post_fields`.

#### CTO Craft partial unique index: `(source, sourceRef)`

A partial unique index on `(source, sourceRef)` (where `source = 'cto_craft' AND sourceRef IS NOT NULL`) was added in migration `20260813000000_add_content_scheduler_source_ref_unique`. It enforces one row per canonical article URL for CTO Craft imports while allowing other workflows, such as weekly `ops_notes` reviews, to create multiple candidates from one source reference. The migration runs a scoped preflight query and aborts with a clear operator message if existing CTO Craft pairs would collide — it never silently deletes or merges rows.

This index is the **domain idempotency key** for the CTO Craft ingestion workflow. Re-running the same import is a no-op at the DB layer; `createMany({ skipDuplicates: true })` returns the actual insert count and the API surfaces `skippedDuplicateCount`.

### Status state machine

```
        create
   ──►  queued  ──approve──►  approved  ──publish──►  published
 draft ──schedule──► queued
            │                    │                       │
            ├──remove──► removed ├──remove──► removed  └───(terminal)
            │                    │
            └────unapprove───────┘
```

- `draft` is used by trusted imports such as CTO Craft while Tom reviews copy. Scheduling a draft promotes it to `queued`; queued items then require explicit approval before publishing. Unscheduled drafts remain review-only.
- `published` is reached only via a manual publish command (`POST /items/:id/manual-publish` for the browser, `POST /items/:id/publish` for the worker) or via the auto-post worker. Both call the shared `publishContentSchedulerItem` service.
- `removed` is a soft-delete; rows are retained.

### CTO Craft integration (task 9dfe56e4)

The CTO Craft recurring tweet-draft pipeline (LangGraph POC, see `docs/specs/cto-craft-tweet-pipeline-tech-design.md`) is the first consumer of the import endpoint above. On each weekly run it:

1. Discovers the latest Tech Manager Weekly issue (public archive).
2. Extracts up to 30 public article links from the issue body.
3. Fetches each article with SSRF-safe bounds (DNS revalidation per hop, response size cap, no cookies/credentials, content-type allowlist).
4. Scores each article against Tom's worldview profile via a structured LLM call. Production runs use a one-shot OpenClaw adapter with strict JSON validation; offline CI continues to use the FakeAngleModel.
5. Selects 3–5 distinct angles ordered by resonance score and evidence strength.
6. Posts the batch to `POST /content-scheduler/imports/cto-craft` with the shared `CONTENT_SCHEDULER_INGEST_SECRET` header. The endpoint creates `draft` items with `source=cto_craft` and `sourceRef=<canonical article URL>`; duplicates within the batch or against pre-existing rows are silently skipped via the partial unique index.
7. Returns a structured JSON envelope (`outcome: created | noop | failed`, `notification` text). Source fetches use an SSRF-safe transport with a bounded retry budget: transient failures are retried with backoff and their per-request attempt history is included in the envelope; an exhausted source-fetch failure is `failed`, never `noop`. Individual article fetch failures are skipped so later articles can still be scored. The cron prompt at `agents/crons/prompts/cto-craft-tweet-drafts.md` announces the `notification` verbatim only on `created`, returns `NO_REPLY` on `noop`, and escalates `failed` to Lox via the standard notify-soft-fail path.

Mission Control surfaces the new drafts through the existing Content Scheduler list flow. Tom approves / schedules / publishes from Mission Control; the workflow never touches approval, scheduling, or publishing state.

---

## API surface

All routes are mounted under `/api/v1` from `services/content-scheduler-api/src/app.ts`.

Browser-facing routes (the scheduler reads and mutations under `/content-scheduler/items*`, `/content-scheduler/reorder`, `/content-scheduler/today-status`, and `/content-scheduler/auto-post/**`) require a bearer credential: either a Clerk session JWT issued by the shared Sindustries Clerk application, or a scheduler service credential from `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS`. The authenticated identity is authoritative for actor attribution — `x-actor` never selects an actor. A missing, malformed, expired, wrong-issuer, or wrong-party credential is `401 AUTH_REQUIRED`; a valid Clerk token for a subject outside `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS` is `403 AUTH_FORBIDDEN`. Both are answered before any route handler or Prisma query runs.

**One exception inside that list: `GET /content-scheduler/auto-post/health` is a liveness surface, not a data surface.** The stable-hostname verification harness (`tests/cloud/scripts/stable-hostname-verification.mjs`) probes that exact URL with no `Authorization` header and requires a 2xx, and `docs/cloud/production-blockers.md` lists it as a staging requirement — so the route is mounted above the browser gate and resolves a principal *optionally*. The response shape follows the credential:

| Caller | Status | Body |
|---|---|---|
| No credential | `200` | `data.scope = 'liveness'` — `status`, `adapter`, `scope`, `now`. No queue state, no overdue item ids, no Redis result, and no Prisma query runs. |
| Valid service bearer or allowlisted Clerk session | `200` | `data.scope = 'full'` — `adapter`, `queue`, `overdue`, `redis`, `recommended`, `now` (unchanged from before the Clerk cutover). |
| Credential presented but rejected | `401` / `403` | `AUTH_REQUIRED` / `AUTH_FORBIDDEN` — a rejected credential fails closed and is never downgraded to the liveness shape. |

Every other `/content-scheduler/auto-post/**` route (reconcile, items) stays behind the browser gate. The anonymous shape carries no browser-facing scheduler data, so the unauthenticated-visitor rule above still holds for it.

**Browser authorization states.** The Content Scheduler tab resolves its own authorization before it loads any data: it calls `GET /auth/principal` first and only fetches items when the answer is `200`. A `403` renders a tab-local **Not authorized** state and mounts no calendar or composer; a `401` — or a token that could not be obtained at all — renders a fail-closed authentication error with an explicit **Retry**. Any scheduler data already on screen is cleared when the credential stops being accepted, and the background poll stops while the tab is in a refused state.

**Auth-failure telemetry.** Both sides emit a sanitized structured event on an authentication refusal: the API (`services/content-scheduler-api/src/middleware/requireAuth.ts`) logs the route template, method, status, reason category, environment, correlation id and principal kind when known; the browser client (`apps/mission-control/src/contentSchedulerApi.js`) logs the route template, method, status and reason. Neither event carries a bearer value, a cookie, a raw claim, a full Clerk user id, service credential material, item content, or approval data.

The legacy `tasks_api_session` cookie path (cookie parsing plus the cross-schema `tasks_api."ApprovalSession"` read) was removed with the Clerk cutover: the browser credential for this service is a bearer token, never a cookie. Machine callers are unaffected — they keep their own route-specific secrets (`x-actor-secret` for the publish worker, `x-content-ingest-secret` for the CTO Craft import), and those routes are mounted before the browser gate so the gate can never shadow them.

Design: `docs/specs/content-scheduler-clerk-auth-tech-design.md` (task `7f3ba2e1`).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/content-scheduler/items` | List non-`removed` items. Includes the `autoPost*` fields. Used by the calendar grouping helper. |
| `POST` | `/content-scheduler/items` | Create a new item. Defaults: `status=queued`, `source=manual`, `position=next` |
| `PATCH` | `/content-scheduler/items/:id` | Edit `body`, `scheduledFor`, `source`, `sourceRef`. Scheduling a draft promotes it to `queued`; reschedules preserve HH:MM client-side and the server stores ISO. Re-evaluates the auto-post schedule when `scheduledFor` changes. Returns 503 `AUTO_POST_SCHEDULE_FAILED` if the adapter rejects. |
| `POST` | `/content-scheduler/items/:id/approve` | Set `approvedAt`/`approvedBy`. Enqueues auto-post job. Returns 503 `AUTO_POST_SCHEDULE_FAILED` if the adapter rejects the enqueue. |
| `POST` | `/content-scheduler/items/:id/unapprove` | Clear approval. Cancels auto-post job. |
| `POST` | `/content-scheduler/items/:id/publish` | **Worker-owned** manual publish. Authenticated by the machine `x-actor-secret` header; a browser or Clerk bearer alone is rejected. Mounted before the browser gate. Runs `guardPublish` then `publishContentSchedulerItem`. On success, cancels any in-flight delayed job and bumps the schedule version. |
| `POST` | `/content-scheduler/items/:id/manual-publish` | **Browser-owned** manual publish. Same gate as every other browser route (Clerk session bearer or scheduler service bearer). The actor is the verified principal only — a client-supplied `x-actor` header cannot override it — and the response echoes that actor. Runs the SAME publish implementation as the worker route (`services/content-scheduler-api/src/routes/contentSchedulerManualPublish.ts`). |
| `POST` | `/content-scheduler/items/:id/remove` | Soft-delete; sets `status=removed`, `removedAt=now`. Cancels any in-flight delayed job. |
| `POST` | `/content-scheduler/reorder` | Body: `{ ids: string[] }`. Rewrites `position` for `queued` items only. |
| `GET` | `/content-scheduler/today-status` | `{ publishedCount, cap, publishedItemId }` for `Pacific/Auckland` today. Drives the day-status banner and the "max reached" UI hint. |
| `POST` | `/content-scheduler/imports/cto-craft` | Trusted internal batch import used by the [CTO Craft LangGraph workflow](#cto-craft-integration-task-9dfe56e4). Creates `source=cto_craft, status=draft, position=0`; callers may provide an optional ISO 8601 `scheduledFor` (the CTO Craft workflow staggers batches one day apart). Authenticated via `x-content-ingest-secret` when `CONTENT_SCHEDULER_INGEST_SECRET` is configured; pass-through when unset. Idempotent via the partial `(source, sourceRef)` unique index — re-running returns `createdCount=0`. |

### `guardPublish` outcomes

`guardPublish` is the single source of truth for "can this item publish right now?". It returns one of:

- `{ ok: true, ... }` — proceed.
- `{ ok: false, code: 'not_approved' }` — `approvedAt IS NULL`. The `Publish` button is also disabled in the UI.
- `{ ok: false, code: 'already_published_today' }` — `today.publishedCount >= cap` and the item is not the one already published.
- `{ ok: false, code: 'missing_credentials' }` — `getXClient()` returned `null` because the X OAuth env vars are not set; the publish route returns `503`.

The route maps each guard code to a structured `4xx`/`5xx` response with a stable error code. The Mission Control client surfaces these inline.

---

## Runtime flow

### Calendar view

1. Mission Control mounts `ContentSchedulerTab`.
2. The tab first calls `GET /auth/principal` with the Clerk session bearer. Only a `200` allows it to proceed; `403` renders the not-authorized state and `401` a fail-closed authentication error. On success the tab calls `GET /items` and `GET /today-status` in parallel; the 30s `setInterval` keeps them fresh while the tab is mounted and visible.
3. `groupItemsForCalendar(items, days, 'Pacific/Auckland')` partitions items into one bucket per day-key plus an `Unscheduled` bucket for items with no `scheduledFor` or a date outside the 10-day window.
4. The grid renders 10 day columns labelled "Wed 16 Jul" style (weekday short + day + month short), plus an `Unscheduled` overflow panel.
5. Tom drags a non-published card onto a different day column:
   - `dataTransfer.setData('text/plain', itemId)` on drag start; `preventDefault` + `setDragOverId` on drag over.
   - On drop, the client calls `dayDropBlocked(publishedByDayKey, targetDayKey, itemId)` first.
     - If the target day already has a published item, no API call is made; the UI shows the inline error `"Already has a published post — choose another day."` and the drag is refused at the UI layer.
   - Otherwise the client computes `rescheduleIsoForDay(item, targetDayKey)`: preserves the existing HH:MM if present, defaults to `09:00` if not, and uses `Intl.DateTimeFormat` with `timeZone: 'Pacific/Auckland'` to get the correct UTC offset (handles NZST/NZDT and the DST start edge).
   - The client calls `PATCH /items/:id` with `{ scheduledFor: <new ISO> }` and reloads.
6. Published cards have `draggable={false}`, a greyed style, and a "Published" badge. Their day column shows a `✓ Published` indicator.
7. The day-status banner at the bottom shows `✓ N / cap posts published today` from the latest `today-status` poll.

### Open-edit draft ownership (task 8352c722)

The 10s refresh replaces the queue with fresh server copies. An open edit
form owns its draft for the duration of the edit session:

- The Content Scheduler API and database remain the source of truth for
  **persisted** item state.
- An open edit form's local React state is the source of truth for an
  **unsaved** draft. A background read must not mutate that draft.
- `SchedulerItemCard` adopts server values into the draft only when no edit
  session is open — on the initial render, when the operator clicks **Edit**
  (which snapshots the latest server copy), and again after **Cancel** or a
  completed **Save**.
- The guard covers both single items and threads, and it does not depend on
  whether the server copy happens to be byte-for-byte equal. A poll returns
  newly allocated objects, so reference equality is not a proxy for "the
  server changed" — the thread draft used to be clobbered even when the
  server copy was identical.
- Rows that are **not** being edited still refresh normally, so auto-posted
  items keep appearing while another row is mid-edit.

The Content Scheduler API remains authoritative after **Save**. Before
**Save**, the local draft wins against background refreshes by design. Save
is last-write-wins: the API has no version/precondition contract, so a
concurrent remote edit is still overwritten by a later **Save**. Conflict
detection is a separate API product decision.

### Publish (manual)

1. Tom clicks **Publish** on an approved item whose `scheduledFor` has arrived.
2. The Mission Control client calls `POST /items/:id/manual-publish` with the Clerk session bearer. It does **not** call the worker-owned `POST /items/:id/publish` (that route requires the machine `x-actor-secret`), and it sends no `x-actor` header: the verified principal is the only actor the route accepts.
3. The route calls `guardPublish(item, today)`. Any non-`ok` outcome is returned as a structured `409` (cap) or `400` (not approved) response.
4. On `ok`, the route calls `publishContentSchedulerItem` which:
   - Fetches the X client (`RealXClient` or `FakeXClient`).
   - Posts the tweet via OAuth 1.0a.
   - On success: sets `publishedAt`, `publishedUrl`; cancels any in-flight auto-post job.
   - On failure: writes the error to `publishError` and leaves `status` at `approved` so Tom can retry.
5. The route returns the updated item. The client reloads.

### Auto-post (event-driven delayed jobs)

The auto-post flow is a delayed-job trigger that fires **once** at each item's `scheduledFor`. It is event-driven through a provider-neutral `JobSchedulerAdapter` — no polling loop, no in-process sleep timer. The local durable implementation is BullMQ + Redis (`contentSchedulerJobs.bullmq.ts`); the in-process adapter is documented in the **In-process adapter** section below and is intentionally limited to tests and ephemeral dev.

**Trigger path:**

1. Tom approves an item (or `PATCH /items/:id` with a new `scheduledFor`).
2. The route layer calls `decideAutoPostAction(prior, next)`. Pure function that returns `schedule` / `cancel` / `noop`.
3. The route layer applies the decision through the registered `JobSchedulerAdapter`:
   - `schedule` → `adapter.scheduleAutoPost({itemId, scheduledFor, scheduleVersion})` → returns `{jobId}`. The route persists `autoPostJobId`, bumps `autoPostScheduleVersion`, and stamps `autoPostScheduledAt` + `autoPostLastEnqueuedAt`.
   - `cancel` → `adapter.cancelAutoPost(jobId)` (best-effort). The route bumps `autoPostScheduleVersion` and clears `autoPostJobId`.
4. The adapter fires the job once at `scheduledFor` and calls the registered handler with the job payload.

**Worker path (job handler):**

1. `processAutoPostJob({itemId, scheduledFor, scheduleVersion})` loads the current item from the DB.
2. Early-exit checks (return structured `rejected-*` outcomes without publishing):
   - Item missing → `rejected-not-found`
   - Status `removed` → `rejected-removed`
   - Status `published` → `rejected-already-published`
   - `item.autoPostScheduleVersion > job.scheduleVersion` → `rejected-stale-version` (defense in depth against missed cancellations)
   - `item.scheduledFor > now + 1s` → `rescheduled-early-fire` (clock skew; re-enqueues for the remaining delay)
3. Calls `publishContentSchedulerItem(itemId, 'auto')` (shared service).
4. On success, clears `autoPostJobId`, bumps `autoPostScheduleVersion`, stamps `autoPostLastEnqueuedAt`.
5. On failure (X API error, missing credentials), the publish service writes `publishError` and leaves `status='approved'`. The worker returns `failed-publish-error` or `failed-missing-credentials`. The queue adapter is configured to **not** retry (domain failures are terminal — Tom re-triggers manually via the existing Publish button).

**Schedule state machine:**

| Prior status | New status | New scheduledFor | Action |
| --- | --- | --- | --- |
| any | `published` | (n/a) | cancel any prior job, bump version |
| any | `removed` | (n/a) | cancel any prior job, bump version |
| any non-approved | (n/a) | (n/a) | cancel any prior job |
| `approved` | `approved` | cleared | cancel any prior job |
| `approved` | `approved` | unchanged + job present | `noop` |
| `approved` (or other) | `approved` | set / changed | schedule (or replace) job, version+1 |

### Timezone handling

- All calendar math is in `Pacific/Auckland`. The `SCHEDULER_TIME_ZONE` constant in `contentSchedulerCalendar.js` is the single source of truth.
- `Intl.DateTimeFormat` (with `timeZoneName: 'longOffset'`) is used to compute the correct UTC offset for any given local date — this avoids the bug where fixed-offset libraries give the wrong answer across the NZ DST start (last Sunday of September).
- Day boundaries are computed via `getAucklandDayKey(value, 'Pacific/Auckland')`, which formats a Date as `YYYY-MM-DD` in the target zone.
- The server (`getAucklandTodayParts`) and the client (`buildCalendarDays`) use the same Intl-based approach so the UI's "today" matches the server's "today" for publish-cap checks.

---

## Data contracts and observability

- API responses are JSON. Errors carry `{ error: { code: string, message: string } }` shapes — clients pattern-match on `code`, not on `message`.
- The X client is selected at request time from env vars: `X_CLIENT=real` forces `RealXClient`; otherwise `getXClient()` returns `RealXClient` only when **all four** of `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` are set, else `null`. Local dev / CI default to `FakeXClient` (set by tests).
- Mission Control never logs X tokens. The server logs publish success/failure at INFO / ERROR with the item id and the truncated error message.
- The auto-post worker logs job enqueue / fire / cancel at INFO with `jobId`, `itemId`, and `version`.

### Env vars

- `X_CLIENT` — `real` forces `RealXClient`. Otherwise `RealXClient` is used only when all four `X_API_*` env vars are set.
- `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` — OAuth 1.0a credentials for X. Missing one returns `null` from `getXClient()`.
- `CONTENT_SCHEDULER_JOB_ADAPTER` — `in-process` (default) or `bullmq`. The API entrypoint must install the matching adapter at boot.
- `CONTENT_SCHEDULER_REDIS_URL` / `REDIS_URL` — Redis connection string. Used by the (not-yet-wired) BullMQ adapter.
- `CLERK_JWT_KEY` (preferred — offline verification) or `CLERK_SECRET_KEY` — Clerk session verification material for the browser surface.
- `CONTENT_SCHEDULER_API_CLERK_ISSUER` — the exact Clerk issuer for this environment. A token from any other issuer is rejected.
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS` — JSON array of `{ "clerkUserId": "user_...", "actor": "..." }`. The allowlist is keyed by the immutable Clerk `sub`; email is never an authorization key.
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES` — comma-separated EXACT origins (no wildcards, no paths) allowed to present a Clerk session token.
- In production all of the above are required: the service fails to boot rather than start with an un-authorizable browser surface.
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES` — comma-separated EXACT Mission Control origins. This list is also the source of the authorised Clerk `azp` set (see [Deployment contract](#deployment-contract) below): the allow-list is derived, so widening it widens authorisation.
- `CONTENT_SCHEDULER_PROCESS_ROLE` — which process this is: `api` or `worker`. The workspace runs BOTH from one source tree and one config loader, so the loader has to know which requirements belong to which process. `api` (the default when the variable is absent) keeps the full browser-auth requirement; `worker` (the auto-post queue consumer, which never verifies a Clerk token) is exempt from the Clerk block ONLY — every other production requirement still applies to it. The role is declared per child in the platform manifest (`infra/cloud/platform/platform-services.mjs`), never inherited from the app environment, so an app-level value can never exempt the API.

#### Deployment contract

The service env vars above are not set directly by an operator. The platform provisions them, and the contract spans six places — a required-source list that lives in only one of them is not a contract:

| Stage | Staging | Production |
|---|---|---|
| Environment source (GitHub) | `STAGING_CONTENT_SCHEDULER_API_CLERK_{SECRET_KEY,ISSUER,AUTHORIZED_USERS}` | `PRODUCTION_CONTENT_SCHEDULER_API_CLERK_{SECRET_KEY,ISSUER,AUTHORIZED_USERS}` |
| App-level secret (Fly) | `PLATFORM_CONTENT_SCHEDULER_API_CLERK_{SECRET_KEY,ISSUER,AUTHORIZED_USERS}` | same names |
| Child process env var | `CLERK_SECRET_KEY`, `CONTENT_SCHEDULER_API_CLERK_{ISSUER,AUTHORIZED_USERS,AUTHORIZED_PARTIES}` | same names |

- The mapping lives in `infra/cloud/platform/platform-environments.mjs` (source names + `requiredSourceNames`), `infra/cloud/platform/platform-provision-secrets.mjs` (app-level registration) and `infra/cloud/platform/platform-services.mjs` (child-process mapping).
- The local→source translation table is `LOCAL_SOURCE_MAP` in `infra/cloud/scripts/bootstrap-platform.sh`; the published local keys are in `infra/cloud/env/bootstrap-{staging,production}.env.example`; the environment sources are provided by `.github/workflows/deploy-{staging,production}-platform.yml`.
- `CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES` is not an operator-entered value — it is derived per environment from that environment's own Mission Control origin (`corsAllowedOrigins.contentSchedulerApi`), and the Clerk `azp` set is derived from it in turn. **The Clerk `azp` check is the environment separator:** a staging-origin token is rejected by the production scheduler even though both environments share one Clerk instance and therefore one issuer.
- Every fixture that mirrors this contract must move with it: `infra/cloud/scripts/tests/bootstrap-{staging,platform}.test.sh`, `infra/cloud/platform/tests/platform-provision-secrets-cli.test.mjs` (`stagingEnv()`), `infra/cloud/platform/tests/platform-supervisor.test.mjs` (`fullParentEnv()`), and `tests/cloud/fixtures/production-provisioning-state.example.json`. The manifest alone is not the contract.
- If the environment sources are missing, the provisioning refusal is correct and the service must not be deployed around it. Localhost-only evidence cannot satisfy the deployed acceptance criteria.
- The manifest and the loader are held together by a test, not by a comment: `services/content-scheduler-api/test/manifestRoleContract.test.ts` builds each child's environment FROM the manifest and then loads the shared loader with it at `NODE_ENV=production`. A requirement added to the loader without a matching mapping entry fails that test instead of crash-looping a child in the next staging window.

### Staging auth matrix runner

The deployed acceptance evidence for the cross-subdomain browser contract is produced by `scripts/ops/content-scheduler-staging-matrix.mjs` (task `7f3ba2e1`, PR #1241). One command, one machine-readable evidence file:

```bash
CONTENT_SCHEDULER_MATRIX_BEARER=<allow-listed clerk jwt> \
CONTENT_SCHEDULER_MATRIX_FORBIDDEN_BEARER=<valid clerk jwt, not allow-listed> \
CONTENT_SCHEDULER_MATRIX_SERVICE_BEARER=<scheduler service bearer> \
node scripts/ops/content-scheduler-staging-matrix.mjs \
  --api-base https://content-scheduler-api.staging.<domain> \
  --shell-origin https://mission-control.staging.<domain> \
  --out /tmp/ac4-staging-matrix.json
```

- What it asserts: a signed-out read is `401 AUTH_REQUIRED` **JSON** (not an HTML redirect, not data); the legacy `tasks_api_session` cookie is not a credential; a malformed bearer is `401`; a valid-but-unallow-listed subject is `403 AUTH_FORBIDDEN` with no item payload; an allow-listed subject reads `200`; the preflight from the exact Mission Control origin is answered with that origin echoed back and `Authorization` allowed; a foreign origin is never echoed back; and the service bearer still reads the surface unchanged (AC5).
- A row whose credential was not supplied is recorded as **skipped**, never as passed. An unprovisioned staging is a fact to report, not a pass.
- Credentials are read from the environment and are never written to the evidence file or to stdout.
- **Where each credential comes from.** The runner does not mint credentials; the operator supplies them.
  - `CONTENT_SCHEDULER_MATRIX_BEARER` — the session token of an **allow-listed** Clerk identity. Sign in to the Mission Control staging origin, open the native Content Scheduler tab, and copy the `Authorization: Bearer …` header of a scheduler request from the browser network tab.
  - `CONTENT_SCHEDULER_MATRIX_FORBIDDEN_BEARER` — the same, taken from a Clerk identity that is **valid but not on the scheduler allow-list** (a second account). It must be a real token: the row asserts `403 AUTH_FORBIDDEN`, not `401`, so an expired or malformed token would not satisfy it.
  - `CONTENT_SCHEDULER_MATRIX_SERVICE_BEARER` — the scheduler's machine credential (`CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS`), the same one the auto-post worker uses.
- **Mint the two browser tokens in a browser, not with `mint-clerk-session-jwt.sh`.** A scripted token carries `azp: None`, and the party gate answers such a token `401 AUTH_REQUIRED` for every subject, including the allow-listed one — that 401 is the party gate answering, not a verdict about the subject, so a scripted token cannot prove either row. A browser-minted session token carries `azp` and can.
- **A cold boot and a 60-second token do not fit in one invocation — wake the platform first.** The cold boot was measured at 72 s and 211 s, and a Clerk session token lives 60 s: the credentials are supplied BEFORE the run, so a wait that covers the cold boot spends the token before the first row is sent (the two browser-token rows are then skipped as expired and the run exits 3, with the platform healthy seconds later). The runner checks the credential **before** the wait and warns when the window can spend it, and `--wake-only` does the waiting on its own — it runs no rows and writes **no** evidence file, so it can never be mistaken for the AC4 evidence:
  ```bash
  node scripts/ops/content-scheduler-staging-matrix.mjs --wake-only \
    --api-base https://content-scheduler-api.staging.<domain>
  # PLATFORM UP ... — now mint the two browser tokens, then run the matrix above
  ```
  A wake-only run exits 0 when the platform answered (3 when it did not) and writes nothing. Mint the tokens **after** the platform answers: the matrix that follows waits for a platform that is already up, so it finishes inside the token's lifetime. **A wake-only run exits 0, which is also what a complete matrix run exits** — so a bare `$?` cannot tell "the matrix ran and every row passed" from "the platform was woken and no row was tested". The proof is the evidence file: `complete: true` **and** exit 0, never the exit code alone. Nothing in the repo consumes this CLI yet, so this is the line to read before something does.
- **The runner starts the platform itself — the manual `fly machine start` step is no longer required.** The deploy workflow stops every platform Machine when the window ends (the cleanup step is `if: always()`), and the platform's Fly config stops the Machine again once it is idle (`auto_stop_machines = 'stop'`). A stopped platform answers the **first** request with `502` *while the machine boots* — so that first request is the wake-up request, and a runner that probes once throws away the wake-up it just caused: every row is skipped, the run exits `3`, and no evidence is produced. **The runner waits instead**: it probes the liveness surface before the rows and polls for up to `--platform-wait-ms` (default 300 s) until the platform answers `200`, and the evidence file carries the wait (`platformObservation.attempts`, `.waitedMs`, `.waitWindowMs`, `.attemptCap`, `.waitEndedBy`). The wait has **two bounds**, and the evidence says which one ended it: the **window** is a wall-clock deadline (a probe request cannot outlive it, so the wait is at most the window), and the **attempt cap** `--platform-max-attempts` (default 200) is a request budget — the window is a deadline, not a licence to ask thousands of times. **The default window covers a COLD boot, not only a warm one**: measured on the deployed staging platform on 2026-12-16, the scheduler API answered 200 about 72 s after the wake-up in one run and about 211 s after it in another, so the old 60 s default expired while the platform was still coming up and the operator run ended INCOMPLETE (all nine rows skipped, exit 3) with the platform healthy seconds later. The default is 300 s for that reason; `--platform-wait-ms 60000` is still fine for a platform that is already running. The gap between attempts, `--platform-poll-interval-ms` (default 2000), has a **floor of 100 ms**: asking faster turns a readiness wait into a load test against a machine that is still booting. A platform that is still not ready when the wait ends is **not ready**, not broken: the rows are skipped and the run exits `3`, exactly as before. Running `fly machine start --app sindustries-platform-staging` first is still worth doing if you want to skip the wait, but the run no longer depends on it. "The platform is up" is a claim with a timestamp, not a state — a deploy cannot grant "one machine running for the operator run", and a hand-started machine has been observed stopping minutes later — so the precondition is checked **at the moment of the run**, and the evidence says when.
- **A platform that does not answer makes the run INCOMPLETE, not FAILED.** The rows never reached the API, so they cannot be evidence of a contract violation: they are recorded as **skipped** with the reason, and the run exits `3`. Exit `1` stays reserved for a row that reached the API and found it wrong.
- **A request that dies of a transport error is the same thing: skipped, not failed.** The platform can stop *underneath* a run — the deploy's cleanup stops every Machine, and a hand-started one has been observed stopping minutes later — so a request that dies of `socket hang up` never reached the API and the row was never tested. Recording it as a failure would make the evidence read "the contract is broken" about a deployment state, and would report `complete: true`. The runner therefore records a transport error as **skipped** with the error text, and observes the platform **again** at the moment of the failure: that second observation is in the evidence file as `platformObservationAfterFailure`, so the file carries the state at the door (`platformObservation`) *and* the state at the failure. A row whose request died while the platform was still answering is "not tested", not "the platform is down".
- **Accept the run only when the evidence file says `complete: true` AND the process exited 0.** `0 failed` alone proves nothing: a row whose credential had already expired is skipped, never failed, so an incomplete run reports no failures. The exit code says which happened — `0` complete and passing · `1` a row failed (the contract broke) · `2` usage error · `3` incomplete (the contract was not tested).
- **An expired credential is a skip, not a failure.** A Clerk session token is short-lived (60 seconds by default) and the operator copies it out of the browser before running the command. The runner reads the token's `exp` claim — without verifying the signature; the API still does the verifying — and treats a credential that had already expired when the request went out as **skipped** with the reason: that row never tested the API, so it cannot be evidence of a contract violation. A credential that expires *while* a request is in flight keeps the row as a failure, but the detail says the 401 may be expiry rather than a contract violation. Both cases appear in the evidence file as `credentialWarnings`, with the environment variable name and the expiry time — never the credential.
  The skip reason names WHICH of the three happened: already expired when the run started, spent by the platform wait (the row says so and names the way out), or expired between rows.
- **A skip reason never asserts the platform's state without checking it.** "The platform is awake now" was printed by a branch that never looked at the platform's own observation, so a run whose wait ended on the **window** — with the platform still booting — told the operator a false belief about the platform and sent them back into the same non-converging loop. So when a skip reason mentions the platform it quotes a **fresh** observation of it: the same second observation the transport-error path already takes, recorded in the evidence file as `platformObservationAfterSkip` (`null` when no row was skipped for expiry), and the claim carries that observation's timestamp. A platform that never answered is **never** described as awake, and the parenthetical claims the **wait's** length — not an answer that never came.
- The browser half of the matrix — one sign-in with no second prompt, the native Content Scheduler tab, one reversible mutation, and the "Not authorized" state — is **not** automatable from a CLI: Clerk anti-bot may block automated sign-in against a custom domain. The runner emits those rows as a manual checklist with the exact observation to record, and the exact blocker field to fill in when the run is blocked. Run them manually in Chromium and WebKit and record the outcome.
- The runner's own tests are `scripts/test/content-scheduler-staging-matrix.test.mjs` and run in CI. They pin both directions: a conformant API passes every row, and each way the API can be wrong (signed-out data, an HTML answer, a forbidden subject that still receives items, an API that echoes every origin, an API that refuses the shell origin) fails exactly the relevant row.

---

## Adapters: in-process vs BullMQ

The auto-post layer has two adapter implementations that share the same `JobSchedulerAdapter` interface. The choice is made at process boot via `CONTENT_SCHEDULER_JOB_ADAPTER`:

- `in-process` (default) — the in-process implementation in `services/content-scheduler-api/src/routes/contentSchedulerJobs.inProcess.ts`. One `setTimeout` per job, deterministic `in-process:<itemId>:<version>` ids. Survives for the lifetime of the API process. **No Redis required.**
- `bullmq` — the BullMQ-backed implementation in `services/content-scheduler-api/src/routes/contentSchedulerJobs.bullmq.ts`. Uses `CONTENT_SCHEDULER_REDIS_URL` (or `REDIS_URL`). Deterministic `content-scheduler-auto-post:<itemId>:<scheduleVersion>` job ids, `attempts: 1`, `removeOnComplete` / `removeOnFail` policies.

### When to use the in-process adapter

The in-process adapter is fine for local development and short-lived single-process deploys where losing a handful of scheduled posts to a restart is acceptable. It is **not** appropriate for any environment where:

- API processes can restart or crash (all current candidate deploy targets);
- the API and the worker run as separate processes (all current candidate deploy topologies);
- automatic recovery of `approved` items with `scheduledFor > now` after boot is required.

### Why BullMQ is the durable default

When `CONTENT_SCHEDULER_JOB_ADAPTER=bullmq`, both the API process and the worker process register against the same Redis-backed queue. A delayed job enqueued by the API is consumed by the worker even across restarts; the worker process is a real consumer (not a silent no-op). The startup reconciliation sweep (`reconcileAutoPostItems` in `autoPostReconciliation.ts`) re-enqueues any approved item whose queue job is missing and publishes overdue approved items deterministically through the shared service. The sweep is idempotent and runs on every worker boot, so a Redis restart, a clean redeploy, or a worker crash never leaves approved items silently unscheduled.

### Switching adapters

- Set `CONTENT_SCHEDULER_JOB_ADAPTER=bullmq` and `CONTENT_SCHEDULER_REDIS_URL` (or `REDIS_URL`) in the API and worker environments.
- The API and the worker entrypoint pick the adapter at register-time and log the active kind on startup. No code change is required.
- Run the API and the worker against the same Redis. Multiple worker replicas are safe — BullMQ's deterministic `jobId` collapses duplicate enqueues.
- `npm run content-scheduler:worker --workspace services/content-scheduler-api` boots the worker. The worker dynamically imports BullMQ so the in-process dev path does not pay the load cost.
- For local dev without Redis, leave `CONTENT_SCHEDULER_JOB_ADAPTER` unset and the in-process adapter is used. The diagnostic endpoint will report `adapter: "in-process"` and recommend switching to BullMQ for any non-local use.

---

## Runbook notes and common failure modes

### Editing a tweet reverts to the old content a few seconds after typing

- Cause was the 10s background refresh in
  `apps/mission-control/src/tabs/useContentScheduler.js` replacing the
  queue while an edit form was open, and `SchedulerItemCard` copying the
  server copy back into the draft.
- Fixed in task `8352c722` (branch
  `task-8352c722-content-scheduler-edit-poll-clobber`): the card no longer
  adopts server values into the draft while an edit session is open.
- If this symptom returns, check that the `editing` guard is still present
  in both draft-sync effects in `SchedulerItemCard.jsx`. A regression guard
  lives in `apps/mission-control/src/tabs/ContentSchedulerEditDraft.test.jsx`
  — the "survives an unchanged server copy" case is the one that catches the
  thread-path variant, because the thread draft used to be clobbered even
  when the server copy was identical.
- Note the asymmetry when reproducing: the single-item path only showed the
  bug when the server copy actually changed, because its effect dependencies
  masked the unchanged-copy case. The thread path showed it either way.

### `GET /content-scheduler/today-status` returns `publishedCount` >= `cap` for a day Tom is sure he hasn't posted to

- The day boundary uses `Pacific/Auckland`. An X post that landed at `23:30 UTC` (i.e. `11:30 NZST` next day) is counted against the **NZ** day, not the UTC day. Check the item's `publishedAt` and convert to `Pacific/Auckland` to confirm.
- If a row has `status=published` with `publishedAt` on the wrong day, it is a real bug — escalate. Do not delete rows.

### Publish fails with `missing_credentials` even though the X OAuth env vars look right

- `getXClient()` requires **all four** of `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`. Missing one returns `null`.
- Set `X_CLIENT=real` to fail loudly on missing vars rather than silently returning `null`.

### `Pacific/Auckland` day changes mid-session

- The calendar rebuilds day keys on each reload. If the user's browser/system clock drifts, two items can end up in different day columns across reloads. The browser-side `buildCalendarDays(now)` is the source of truth; the server-side `getAucklandTodayParts(now)` is the source of truth for publish-cap checks. If they disagree, server wins — the client must accept the guard result and not retry.

### Item scheduled in NZST but visible as one day earlier / later in the calendar

- This is the NZ DST start (last Sunday of September). At `03:00 local` the clock jumps to `04:00`. Items scheduled at `02:30` on that date are ambiguous. `zonedDateTimeToIso` handles the offset via Intl, but the UI should be inspected directly. If the wrong day is rendered, file a bug — do not edit the data.

### "Item is `approved` with `scheduledFor` but never auto-posts"

- Check that the API process is using a queue provider the worker can also consume (in single-process dev: yes; in any multi-process layout: BullMQ). The in-process adapter is per-process, so jobs scheduled by the API process are not visible to a separate worker process unless both are using a shared provider.
- Check `publishError` on the item for X API / credential failures.
- Check the `autoPostScheduleVersion` — if it has been bumped, the prior job is stale and the worker will exit cleanly when it fires.

### "Duplicate tweets from auto-post"

- The publish service is idempotent for already-`published` items (no re-post). Duplicate tweets indicate a missing or stale-version guard, or that the API process lost its in-process adapter state (e.g. crash and restart). Production should switch to BullMQ so delayed jobs survive restarts.

### "Item was approved, then unapproved, then a delayed job fires"

- Worker checks item status first; an unapproved item exits with `rejected-not-approved`. No publish, no error written. The `autoPostScheduleVersion` bump on unapprove means the worker also has a defense-in-depth check.

### Clock skew

- If the queue fires a job before `scheduledFor + 1s`, the worker reschedules for the remaining delay and returns `rescheduled-early-fire`. The new job carries the bumped `autoPostScheduleVersion`. This is rare in practice but covers the case where BullMQ's delayed set fires slightly early.

### Manual retry after a failed auto-post

- Tom clicks the existing Publish button on the item. The route calls `publishContentSchedulerItem(itemId, 'manual')` (the shared service, same code path the worker would have used), which:
  - Clears `publishError` on success
  - Re-writes `publishError` on failure
  - Returns the same `PUBLISH_FAILED` / `MISSING_CREDENTIALS` codes the worker would have returned

### Production swap to BullMQ

- The BullMQ adapter is wired by default in staging; `bullmq` and `ioredis` are listed in `services/content-scheduler-api/package.json` dependencies.
- Set `CONTENT_SCHEDULER_JOB_ADAPTER=bullmq` and `CONTENT_SCHEDULER_REDIS_URL` (or `REDIS_URL`) in the API and worker environments.
- Run the API process and the worker process against the same Redis. Multiple worker replicas are safe — BullMQ's deterministic `jobId` collapses duplicate enqueues.
- The route, publish service, and worker code do not change. The interface boundary (AC5) makes the swap a single env-var change.
- The worker entrypoint boots a BullMQ `Worker` and runs `reconcileAutoPostItems()` on startup. The `GET /content-scheduler/auto-post/health` endpoint surfaces `adapter`, `queue`, `overdue`, `redis`, and `recommended` so operators can confirm the queue is healthy.

### Service extraction (future, task `94d5e4fc`)

- Content Scheduler tables/routes are owned by `services/content-scheduler-api`; Tasks API must not regain scheduler-domain routes.
- Mission Control will switch from `tasksApi.js` to a new `contentSchedulerApi.js`-equivalent client pointing at the new host.
- The X client lives on the new service, not on Mission Control.
- The design at [`docs/specs/content-scheduler-service-extraction-tech-design.md`](../specs/content-scheduler-service-extraction-tech-design.md) covers the migration plan and the rollback path.

---

## Test plan and E2E coverage

| Layer | Coverage |
|---|---|
| Pure helpers (`contentSchedulerCalendar.js`) | `contentSchedulerCalendar.test.js` covers timezone, NZST/NZDT offset, DST start edge, scheduling defaults, day-key grouping, drop-guard logic |
| UI (`ContentSchedulerTab.jsx`) | `ContentSchedulerTab.test.jsx` covers mount/loading/error/retry, calendar grid layout, drag-and-drop reschedule, Unscheduled overflow, published read-only badge, max-three-per-day inline error, today-status banner |
| API (`services/content-scheduler-api`) | `contentScheduler.test.ts` covers CRUD, approve/unapprove, publish guard outcomes (incl. `not_approved`, `already_published_today`, `missing_credentials`), reorder, today-status |
| Auto-post (`services/content-scheduler-api`) | `contentSchedulerAutoPost.test.ts` covers the job queue adapter, BullMQ placeholder, in-process timer, end-to-end publish-via-auto-post. `contentSchedulerAutoPostDurable.test.ts` covers the BullMQ adapter (deterministic jobId, delay/attempts, cancel/hasJob/ping/queueStats/close), `reconcileAutoPostItems` (re-enqueue / scheduled-active / overdue / limit), `describeItemForReconcile`, and the `resolveRedisUrl` env precedence. |
| Auth (`services/content-scheduler-api`) | `authPrincipal.test.ts` covers principal resolution and the `GET /auth/principal` probe; `clerkGate.test.ts` covers the `401`/`403` gate before Prisma; `manualPublish.test.ts` covers the browser manual-publish route and the actor the route accepts; `corsAllowHeaders.test.ts` covers exact-origin CORS and preflight; `autoPostHealthGate.test.ts` covers the liveness exception to the browser gate |
| Browser client (`apps/mission-control`) | `contentSchedulerApi.test.js` covers bearer-on-every-request, no fetch without a token, the preserved `401`/`403` envelopes, and the browser manual-publish route; `useContentScheduler.test.jsx` covers the principal probe before the data load and the not-authorized / fail-closed states |

Mission Control suite: 161/161 green as of PR #257 merge. The Clerk cutover suites above were added with PR #1241 and are covered by the API and client suites in that PR.

---

## Key file locations

| What | Where |
|---|---|
| UI tab | `apps/mission-control/src/tabs/ContentSchedulerTab.jsx` |
| Calendar helpers | `apps/mission-control/src/tabs/contentSchedulerCalendar.js` |
| API client | `apps/mission-control/src/contentSchedulerApi.js` |
| Calendar grid CSS | `apps/mission-control/src/styles/components.css` |
| Express routes | `services/content-scheduler-api/src/routes/contentScheduler.ts` |
| Publish guard + X client | `services/content-scheduler-api/src/routes/contentSchedulerPublish.ts` |
| Shared publish service | `services/content-scheduler-api/src/routes/contentSchedulerPublishService.ts` |
| Auto-post jobs adapter | `services/content-scheduler-api/src/routes/contentSchedulerJobs*.ts` |
| Auto-post worker | `services/content-scheduler-api/src/workers/autoPostWorker.ts` |
| Auto-post worker entrypoint | `services/content-scheduler-api/src/workers/autoPostWorkerMain.ts` |
| Prisma model | `services/content-scheduler-api/prisma/schema.prisma` |
| App behavioural contract | `apps/mission-control/SPEC.md` (Flow 7) |
| Principal resolution | `services/content-scheduler-api/src/middleware/authenticate.ts` |
| Auth gate | `services/content-scheduler-api/src/middleware/requireAuth.ts` |
| Browser manual publish | `services/content-scheduler-api/src/routes/contentSchedulerManualPublish.ts` |
| Server env contract | `services/content-scheduler-api/src/config/env.ts` |
| Clerk platform contract | `infra/cloud/platform/platform-environments.mjs` |
| Browser client | `apps/mission-control/src/contentSchedulerApi.js` |
| Client auth state | `apps/mission-control/src/tabs/useContentScheduler.js` |

---

## Known gaps / future work

- **Service extraction** (task `94d5e4fc`): shipped in PR #509; the dedicated `services/content-scheduler-api` boundary is now the source of truth.
- **`draft` affordance**: the data model supports `draft` but the UI never produces one. If a "save without queueing" button is added, it should land in a follow-up PR.
- **Multi-channel publishing**: ACs are X-only. TikTok, LinkedIn, etc. are future channels.
- **Media attachments** (images / video): not supported in the model or the X client. Future work.
- **Deployed staging evidence (AC4)**: the cross-origin bearer matrix — signed-out, allowed, forbidden, one reversible mutation, one sign-in, and no second prompt — must be run against a **deployed staging** API and Mission Control. Localhost-only evidence cannot satisfy it, and the six `*_CONTENT_SCHEDULER_API_CLERK_*` environment sources must exist before the staging API can boot at all. Until then no acceptance criterion is ticked.
- **Thread composition**: a single Content Scheduler item is a single tweet. Thread drafts are out of scope for v1.
- **Per-user actor attribution**: `approvedBy` is a free-form string. The future Multi-user support work should formalise this.
- **BullMQ wiring**: the `bullmq` adapter is a throw-stub. Wire it up + add `bullmq`/`ioredis` deps + flip `CONTENT_SCHEDULER_JOB_ADAPTER` for production.

## Threads (multi-part stories)

Threads are first-class Content Scheduler items: one aggregate id, one
calendar row, ordered root + reply tweets that publish as a single
chained X thread. Tasks `1016cbff` slice 1/3 (PR #594 — schema) and
slice 2/3 (PR #598 — atomic publish + retry) shipped the schema and the
publish orchestrator; slice B (PR B, in this branch) wires the
create/update/GET surface and the Mission Control UI for threads. The
Ivy weekly-flow classifier (slice C, AC4 + AC5) is the remaining work.

### Aggregate model

- `ContentSchedulerItem.kind = 'thread'` extends the existing
  single-tweet model. Position 0 is the parent row's `body`; positions
  1..n live in `ContentSchedulerThreadPart` rows keyed by
  `(itemId, position)`. The API normalises both shapes into one ordered
  `parts` array on read so clients do not need a second visual model.
- A thread has 2–7 parts; each part body is non-empty and ≤280 code
  points. The bounds are server-enforced on POST/PATCH.
- All thread parts share the aggregate's `source`, `sourceRef`,
  `scheduledFor`, status, approval metadata, and auto-post job. The
  scheduled day is the aggregate's day; replies do not occupy separate
  calendar days.

### Create / update API surface

- `POST /content-scheduler/items` accepts
  `{ kind: 'thread', parts: [{ body }, ...], source?, sourceRef?,
  scheduledFor? }`. `parts[0]` becomes the root tweet (stored on the
  parent `body`); `parts[1..n]` become `ContentSchedulerThreadPart`
  rows in one transaction. `body` is rejected when `parts` is present
  to keep the root text single-sourced.
- `PATCH /content-scheduler/items/:id` with `kind: 'thread'` and a new
  `parts` array replaces the full ordered list atomically. Editing an
  approved thread clears approval (status → `queued`, approvedAt/By →
  null) and bumps the auto-post schedule version so any in-flight
  delayed job sees the new version.
- `GET /content-scheduler/items` returns the `parts` array on every
  row (sorted by position ascending).

### Publish + recovery (cross-reference)

The atomic-publish + reverse-deletion flow lives in
`services/content-scheduler-api/src/routes/contentSchedulerThreadPublish.ts`
(documented as part of PR #598). Compensation deletes tweeted replies
in reverse order on partial failure; unrecoverable delete failures flip
the item to `cleanup_required` and the operator retries via
`POST /items/:id/retry-publish` (thread-only).

### Mission Control surface

The composer has a `Single tweet` / `Thread` kind selector. Thread mode
renders one textarea per part with live `n/280` counts and Add / Remove
/ Move-up / Move-down controls. The card renders one calendar row with
a `Thread · N parts` badge, a collapsed root preview, and an `Expand`
toggle revealing the numbered reply parts. Editing a thread replaces
the full list via one aggregate `PATCH`; the UI surfaces the
"editing an approved thread clears approval" behaviour with an inline
note and requires Tom to re-approve.

### Atomicity limitation (X public API)

X exposes separate create / delete calls and no transaction or
idempotency key. Literal cross-system atomicity is impossible; this
design interprets AC3 as **compensating all-or-none publication with
explicit recovery**:

- local validation failures post nothing;
- known partial failures are rolled back automatically;
- cleanup failures are never hidden or called successful;
- retries cannot create a second chain while known remote remnants
  exist.

A startup/worker reconciliation pass inspects stale `publishing`,
`rolling_back`, and `cleanup_required` attempts. It retries only known
cleanup, never blindly replays creates. Unknown-outcome crash windows
require operator inspection of X and remain a surfaced
`cleanup_required` state rather than risking duplicate posts.
