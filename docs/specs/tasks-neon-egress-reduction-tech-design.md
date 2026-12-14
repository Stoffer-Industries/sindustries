---
status: shipped
task_id: f597a4a3-027e-4146-9276-2967a8e43b59
product_spec: n/a (code task; task description is the source of truth)
shipped_pr: 1179
shipped_date: 2026-12-11
---

# Reduce Tasks/Neon egress from full-thread polling — tech design

## Links and delivery metadata

- Task: `f597a4a3-027e-4146-9276-2967a8e43b59` (`💻 Reduce Tasks/Neon egress from full-thread polling`)
- Tasks API record: `https://tasks-api.sindustries.co.nz/api/v1/tasks/f597a4a3-027e-4146-9276-2967a8e43b59`
- Product spec: none; this code task's description and acceptance criteria are the product contract.
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-f597a4a3-neon-egress-reduction`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-f597a4a3-neon-egress`
- Repositories involved: `sindustries` only.
- Status: **shipped** — this design's contract landed in PR #1179 (merged 2026-12-11T11:07:08Z). The card-projection amendment is a separate design, `docs/specs/tasks-card-cold-load-projection-tech-design.md` (PR #1225, merged 2026-12-14T00:28:16Z).
- Measurement record: `docs/ops/tasks-neon-egress-measurement.md` — AC1 is closed on §4's board-only real-time measurement (2026-12-14).
- **The sections below are the design as written before implementation.** Where shipped behaviour differs from the plan, the paragraph is annotated in place rather than rewritten, so this stays an honest record of what was planned and of what actually shipped.
- Clarification: no clarification is needed before implementation because the task fixes an internal read contract with explicit acceptance criteria. The assumptions are that all authenticated Tasks users currently see the same task collection, a global list revision may conservatively invalidate every list filter, and preserving complete data in `GET /tasks/:id` is sufficient for detail/edit flows.

## Problem and observed baseline

The visible Tasks board calls `GET /api/v1/tasks?sort=priority&limit=10000` every three seconds. Each request currently asks Prisma for tags, delivery-evidence comments, approvals, attention-owner rows, and dependency rows for every task, then maps almost the full task object. Even though list comments are replaced with `[]` before the HTTP response, the database still returns marker comments and all other relation rows to the API process on every poll. There is no conditional request path, so an unchanged board repeats both the database reads and a full HTTP payload. *(Shipped behaviour, 2026-12-14: the board calls the same route every **30 s**, not every three seconds — `apps/tasks/src/useTasks.js:5` `DEFAULT_REFRESH_INTERVAL_MS = 30000`, `:11` `STREAM_FALLBACK_REFRESH_INTERVAL_MS = 30000` — and does not poll the list at all while the change stream is live (`:36` `enableStream = true`; `:218-222` `effectiveRefreshIntervalMs = null` when `streamStatus === 'live'`). The conditional request path exists: the list answers `304` with a 0-byte body while the list revision is unchanged, so an unchanged board no longer repeats the database reads and a full payload.)*

The task records a production baseline of 5.53 GB Neon transfer for its measured window and an extrapolated run rate of approximately 21.6 GB/month. A later read during design investigation returned `data_transfer_bytes=1,677,477,162`; that snapshot is useful corroborating evidence but is not treated as the final before/after result because its exact billing window must be recorded alongside the implementation measurement. *(Corrected 2026-12-14: the ~21.6 GB/month figure is retired — it is these same bytes over the wrong divisor (7.68 d). The production baseline is the branch counter over the launch plan's billing period, `5 531 371 392 B / 2.000 d` = `2.766 GB/day` = **83.0 GB/month** (`docs/ops/tasks-neon-egress-measurement.md` §1). AC1 is now closed on that record's §4 board-only real-time measurement: 192 457 B per board list response at the real cadence ⇒ 108.8 MB/month at 8 visible hours/day = 2.2 % of the 5.00 GB/month ceiling (a floor — §4.1's rate is re-read after the next production deploy). The `1,677,477,162 B` snapshot in this paragraph remains corroborating evidence only.)*

Mission Control's content-scheduler tab also polls every ten seconds while mounted, including while hidden. It uses a different API contract, but it contributes avoidable database traffic and is explicitly in this task's scope. *(Shipped behaviour, 2026-12-14: Mission Control's content-scheduler scheduler runs on a **30 s** cadence — `apps/mission-control/src/tabs/useContentScheduler.js:31` `SCHEDULER_POLL_INTERVAL_MS = 30_000`, installed at `:79` — against the separate content-scheduler service base (`apps/mission-control/src/contentSchedulerApi.js:20-27` `contentSchedulerApiBaseUrl()`, which resolves the base, not the cadence) rather than every ten seconds, and it contributes **no recurring** board-list bytes: the Tasks full-list read (`fetchAllTasks`, `apps/mission-control/src/tasksApi.js:57`) is a mount-time fetch, not a poll, so it moves bytes once per mount of the **Flow Metrics** tab (`apps/mission-control/src/tabs/FlowMetricsTab.jsx:222`, inside `useEffect(…, [])`) and not again thereafter. The two tabs are distinct — the **content-scheduler** tab polls the separate content-scheduler service on the cadence above, while the Tasks read lives in the **Flow Metrics** tab; different tabs, different routes. Both facts are recorded in `docs/ops/tasks-neon-egress-measurement.md` §4.)*

## Scope

### In scope

- Replace the Tasks list response with an explicit bounded summary contract.
- Keep `GET /tasks/:id` as the complete detail contract.
- Add a durable, database-backed list revision and HTTP `ETag` / `If-None-Match` handling that can return `304` before running the list query.
- Slow visible Tasks-board polling from 3 seconds to 30 seconds while preserving immediate refresh on focus, visibility restoration, and successful mutation.
- Slow Mission Control content-scheduler polling from 10 seconds to 30 seconds and suppress it while the document is hidden.
- Add repeatable measurement evidence and project the measured steady-state transfer to a monthly figure.
- Update `apps/tasks/SPEC.md`, `apps/mission-control/SPEC.md`, and the Tasks system/API documentation.

### Out of scope

- Server-Sent Events or another push transport. Task `a3eaf271-ce86-4362-8a99-6252c4e35ebd` owns that follow-up. *(Superseded 2026-12-14: that follow-up shipped as PR #1175, merged 2026-12-09T17:07:14Z — the durable change cursor and the throttled SSE task change stream — and the board consumes it by default with a polling fallback, so SSE is no longer out of scope.)*
- Changing task write semantics, workflow gates, authentication, or authorization.
- Caching private task bodies in shared/CDN caches.
- Replacing cursor pagination or changing filter semantics.
- Optimizing unrelated Mission Control tabs.

## Ownership boundary check

The natural source of truth is **database-backed Tasks domain data**, owned by `services/tasks-api`. The summary projection and its revision belong in that service because they describe when its own list resource changes. The Tasks and Mission Control apps are direct consumers; they own polling cadence and local conditional-cache state, not the revision.

A durable database revision is chosen instead of an API-instance-local cache. It works across multiple Fly instances and restarts, and it lets the API answer a matching conditional request after reading one tiny row rather than re-reading the task collection. A client-only interval increase would reduce frequency but would leave every remaining poll expensive and would create avoidable migration work once conditional reads are added. The durable boundary is comparable in effort and materially safer, so no interim shim is proposed.

The global revision intentionally over-invalidates filtered list representations when any summary-visible task field changes. This is a conservative correctness trade-off: unnecessary full responses after real writes are acceptable; serving a stale board is not. Per-filter materialized revisions would add state and synchronization complexity without meaningful benefit at the current write rate.

## Proposed API and data model

### 1. Durable list revision

Add a singleton model and migration in `services/tasks-api/prisma/schema.prisma`:

```prisma
model TaskListRevision {
  key       String   @id @default("summary")
  revision  BigInt   @default(0)
  updatedAt DateTime @updatedAt
}
```

The migration inserts `key='summary'` and installs PostgreSQL triggers that atomically increment the row after changes to:

- `Task`, for summary-visible scalar fields and archive/create/delete changes. The trigger is statement-level and not column-scoped: any write to `Task` advances the revision, including a write to a detail-only column such as `description`, because over-invalidation is the safe direction.
- `TaskTag`, because summary responses retain compact tag names — adding or removing a tag link changes the payload of that task.
- `Tag`, because the summary carries the tag *name*: a rename changes the payload of every task carrying that tag, and a rename touches neither `Task` nor `TaskTag`. Without this trigger a `304` can hide a renamed tag until an unrelated task write bumps the revision.

The trigger approach is preferred over remembering to call a helper from every route. It covers writes from the API, migrations, repair scripts, and every Fly instance in the same transaction as the mutation. Tables omitted from the summary contract—comments, approvals, attention owners, and dependencies—do not increment this revision. Their complete state remains available from the detail endpoint.

The migration is additive and reversible. Rollback removes the triggers/table and deploys the previous route/client together; no task data is rewritten.

### 2. Summary projection

`GET /api/v1/tasks` keeps its path, filters, sorting, cursor envelope, and authentication, but returns `TaskSummary[]`. The Prisma query uses an explicit `select` rather than `include`.

The summary fields are:

```ts
type TaskSummary = {
  id: string;
  title: string;
  status: string;
  statusChangedAt: string;
  priority: string;
  dueAt: string | null;
  completedAt: string | null;
  assignee: string | null;
  archivedAt: string | null;
  blocked: boolean;
  createdAt: string;
  updatedAt: string;
  taskType: TaskType | null;
  tags: string[];
};
```

The list omits:

- `description` and other unbounded body text;
- `comments`;
- `approvals` and derived workflow-gate rows;
- `attentionOwners`, `topAttentionOwner`, and `attentionOwnerDetails`;
- `dependsOn`, `dependsOnIds`, and `dependencyBlocked`;
- `specChecksum` and other detail-only workflow metadata.

Opening a card fetches `GET /tasks/:id` before rendering the detail/editor surface. That endpoint retains the existing full `Task` contract. A successful mutation already refreshes the list; it also refreshes the currently open detail when necessary so detail-only fields are never inferred from the summary.

The UI's TypeScript contract splits `TaskSummary` from `TaskDetail` rather than keeping one optional-field-heavy type. Components that need detail-only fields receive `TaskDetail`, making accidental use of omitted list fields a compile/test failure.

### 3. Conditional requests

For each authenticated list request:

1. Normalize the list query to the same validated filter/sort/cursor/limit values used by the route.
2. Read only the singleton `TaskListRevision` row.
3. Build a weak entity tag from a contract version, revision, and hash of the normalized query:
   `W/"tasks-summary-v1-<revision>-<query-hash>"`.
4. If `If-None-Match` matches, return `304 No Content` immediately. Do not execute the task list query.
5. Otherwise execute the summary `select`, return the existing page envelope, and attach the ETag.

Response headers:

- `Cache-Control: private, no-cache` (the browser may revalidate but shared caches may not reuse task data).
- `Vary: Authorization`.
- `ETag: ...` on `200` and `304`.

The route accepts standard comma-separated `If-None-Match` values and weak comparison for GET. Malformed or unknown tags are treated as cache misses. The ETag contains no task data or credentials.

The client stores one ETag per normalized list-filter key. A `304` preserves the current array identity, does not clear cards, and does not show a loading state. A `200` replaces the summary collection and stores the returned tag. Authentication changes clear all cached tags.

## Client behavior

### Tasks app

Change `apps/tasks/src/useTasks.js`:

- Default interval: `30_000` ms instead of `3_000`.
- Keep hidden-tab suppression exactly as today.
- Keep immediate refresh on window focus and on the transition back to `visible`.
- Keep immediate list revalidation after create, update, archive, or comment mutation.
- Do not overwrite an open editor's local form state during background list revalidation. The editor is backed by the separately fetched detail object/local draft, not the summary object.
- Avoid setting global loading state for background conditional polls; initial load and user-requested refresh retain loading feedback.

### Mission Control scheduler

Change `apps/mission-control/src/tabs/useContentScheduler.js`:

- Poll every `30_000` ms while visible.
- Skip interval work when `document.visibilityState === 'hidden'`.
- Refresh immediately on focus and visibility restoration.
- Preserve the existing item-local draft ownership in `SchedulerItemCard`; a poll may update server snapshots but may not replace the active draft.

This scheduler change does not reuse the Tasks ETag because it is a different API/domain resource. It is a cadence and visibility optimization only.

## File and module plan

### Tasks API

- `services/tasks-api/prisma/schema.prisma`
- `services/tasks-api/prisma/migrations/<timestamp>_add_task_list_revision/migration.sql`
- `services/tasks-api/prisma/migrations/<timestamp>_add_tag_list_revision_trigger/migration.sql` — the `Tag` trigger that covers a tag rename.
- `services/tasks-api/src/routes/tasks.ts` — conditional route flow and summary query.
- `services/tasks-api/src/routes/tasks/_mapper.ts` — add a dedicated summary mapper; leave detail mapping unchanged.
- `services/tasks-api/src/routes/tasks/_etag.ts` — query normalization, ETag construction, and matching helpers.
- `services/tasks-api/test/read-endpoints.test.ts` — summary/detail contract and HTTP conditional behavior.
- `services/tasks-api/test/task-list-revision.test.ts` — revision invalidation and relation exclusions.
- `services/tasks-api/README.md` and `docs/systems/tasks.md` — document list/detail split and conditional reads.

### Tasks app

- `apps/tasks/src/tasksApi.ts` — `TaskSummary` / `TaskDetail`, ETag-aware list fetch result.
- `apps/tasks/src/useTasks.js` — conditional state handling and 30-second visible polling.
- `apps/tasks/src/tasksApi.test.ts`
- `apps/tasks/src/useTasks.test.js` or the existing nearest hook test.
- `apps/tasks/src/App.test.jsx` and focused components that currently assume detail-only fields are present in list rows.
- `apps/tasks/test/e2e/happy-path.spec.js` — list summary followed by detail fetch, background `304`, and draft preservation.
- `apps/tasks/SPEC.md`

### Mission Control

- `apps/mission-control/src/tabs/useContentScheduler.js`
- `apps/mission-control/src/tabs/ContentSchedulerEditDraft.test.jsx`
- `apps/mission-control/src/tabs/ContentSchedulerTab.test.jsx`
- `apps/mission-control/SPEC.md`

### Measurement

- `services/tasks-api/scripts/measure-list-egress.mjs` — reproducible request/payload/query-count harness using representative production-like task counts without recording task bodies.
- `docs/ops/tasks-neon-egress-measurement.md` — baseline window, after window, Neon transfer bytes, visible-board hours, request cadence, calculation, and monthly projection.

## Measurement and acceptance method

The implementation records both a deterministic lab comparison and a production 24-hour comparison.

### Deterministic comparison

Using a seeded production-representative database:

1. Record task count, tag count, representative description/comment sizes, and the generated fixture seed.
2. Run one hour of simulated visible-board traffic at the old cadence (3 seconds) against the pre-change commit.
3. Reset statistics and run the same write schedule and client concurrency against the candidate:
   - initial `200`;
   - unchanged conditional polls returning `304`;
   - periodic writes that force a new `200`.
4. Record request counts, `200`/`304` counts, database rows/bytes returned where available, and HTTP response bytes.
5. Extrapolate the candidate's measured bytes/hour to 30 days and require no more than 5 GB/month.

### Production comparison

Use two comparable 24-hour windows from Neon consumption metrics: one before deployment and one after deployment. Record exact UTC boundaries and raw `data_transfer_bytes`, not screenshots alone. Normalize by visible-board hours and task-write count if the windows differ materially. The final evidence document includes:

```text
monthly_projection_bytes =
  candidate_24h_data_transfer_bytes / observed_hours * 24 * 30
```

The implementation does not claim AC1 from the design-time snapshots. AC1 is satisfied only when the committed measurement document contains the raw windows, method, calculation, and a result at or below 5 GB/month.

No credentials, DSNs, task bodies, or user tokens are written to the repository.

## Test plan and AC verification matrix

| AC | Planned verification |
|---|---|
| AC1 | `services/tasks-api/scripts/measure-list-egress.mjs` produces a repeatable seeded before/after report; `docs/ops/tasks-neon-egress-measurement.md` records exact production 24-hour windows and monthly projection ≤5 GB. This is operational evidence, not an E2E UI assertion. |
| AC2 | API integration tests assert list keys exactly match `TaskSummary`, omit description/comments/approvals/attention/dependencies, and `GET /tasks/:id` still returns complete detail. Tasks Playwright E2E opens a summary card and verifies detail content appears after the detail request. |
| AC3 | API tests assert first request is `200` + ETag, matching `If-None-Match` is `304` with no list query, unrelated detail-only writes do not invalidate, and summary-visible writes/tag changes do invalidate. Contract tests cover malformed/multiple tags and query-specific ETags. |
| AC4 | Fake-timer hook/component tests assert a 30-second Tasks interval, hidden-tab suppression, immediate focus/visible refresh, and 30-second Mission Control scheduler interval. Mission Control draft tests repeat changed/unchanged poll cases and prove local drafts survive. |
| AC5 | The API, Tasks app, and Mission Control suites above cover summary/detail parity, conditional invalidation, cadence/visibility, representative payload size, and draft ownership. Run relevant typecheck, unit/integration, and Playwright jobs before ready-for-review. |

User-visible flows receive E2E coverage for opening a task from a summary row and preserving an edited task/detail draft across background revalidation. ETag mechanics, trigger invalidation, and polling timers are lower-level protocol behaviors and are more reliable as API integration and fake-timer component tests; browser E2E cannot directly prove that the server skipped its database list query.

## Validation commands

Exact package scripts will be confirmed against each workspace's `package.json` during implementation. The intended gates are:

```bash
npm test --workspace services/tasks-api
npm run typecheck --workspace services/tasks-api
npm test --workspace apps/tasks
npm run typecheck --workspace apps/tasks
npm test --workspace apps/mission-control
npm run typecheck --workspace apps/mission-control
npm run test:e2e --workspace apps/tasks
node services/tasks-api/scripts/measure-list-egress.mjs --help
```

The implementation PR will cite the actual successful commands and CI job names.

## Deployment, compatibility, and rollback

Deploy the API before or together with the Tasks client. Existing automation clients generally consume only summary fields for list/queue discovery; before merging, run their tests against the new contract and move any detail-only consumer to `GET /tasks/:id`. The Python Tasks API client already fetches a detail record for single-task operations and remains the canonical automation path.

The ETag is versioned as `tasks-summary-v1`; changing summary semantics requires a new version so stale browser validators miss safely. A missing revision row is a startup/deploy defect, not permission to silently run the expensive legacy route. Schema preflight/migration validation must catch it.

Rollback order is client first, then API, then trigger/table removal only after the old API is live. The additive table can remain harmlessly during rollback.

## Workflow, cron, skill, and OpenClaw boundaries

- No workflow, cron, skill, or agent-definition changes are required.
- No `~/.openclaw/` files need modification.
- No new secret is required. Production measurement uses the existing operator-owned Neon metrics access and stores only aggregate numbers.
- Task `a3eaf271` may later replace most polling with SSE; this design's summary/detail split and ETag remain the fallback/catch-up contract rather than becoming throwaway work.

## Risks and mitigations

1. **A mutation fails to advance the revision.** Database triggers cover all producers, and integration tests mutate both Task and TaskTag through raw Prisma/API paths.
2. **The list drops data a card still assumes exists.** Split TypeScript types and E2E detail hydration expose accidental dependencies; detail-only rendering waits for the detail fetch.
3. **Global revision over-invalidates filtered clients.** This costs one occasional summary response after a real write but remains far cheaper and simpler than per-filter state.
4. **ETags leak across users.** Responses are private, vary on Authorization, and validators contain only revision/query metadata. If authorization later filters task rows per user, the authorization scope must be added to the representation key before that policy ships.
5. **A 30-second interval feels stale.** Successful local mutations and focus/visibility events refresh immediately. The planned SSE task can provide near-real-time updates later.
6. **Production transfer includes unrelated Neon workloads.** The measurement records request/write volume and uses comparable windows; the deterministic harness isolates this route's contribution.

## Open questions for review

1. Confirm that removing attention-owner/dependency/approval indicators from board summaries is acceptable, with those fields loading on card open. This follows AC2 literally; if a compact board indicator is product-critical, it should be added as a bounded derived scalar and named explicitly before implementation.
2. Confirm 30 seconds as the materially lower visible polling cadence for both Tasks and Mission Control scheduler. It is a 10× Tasks reduction and a 3× scheduler reduction while preserving focus/visibility refresh.
