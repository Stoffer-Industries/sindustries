---
status: draft
task_id: 61a4a22b-1d2d-425f-aa91-f0dec027d460
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Postgres-owned delivery-evidence gate state

## Product intent

Task `61a4a22b-1d2d-425f-aa91-f0dec027d460` removes the measured Tasks API list-route egress caused by shipping delivery-evidence comment bodies from Neon to Node on every fleet heartbeat. The current marker-filtered relation still matches 7,982 of 13,427 comments and has returned about 3.66 GB of comment text in 12 days, projecting to roughly 9 GB/month.

The behavior must not change: the `qa_agent` workflow gate remains dormant while the latest Lobster delivery-evidence state reports an unresolved failure and becomes outstanding under the same marker ordering and suppression rules as today.

## Delivery context

- **Repository:** `Stoffer-Industries/sindustries`
- **Task:** `61a4a22b-1d2d-425f-aa91-f0dec027d460`
- **Task title:** Compute Lobster's delivery-evidence gate state in Postgres, not in the Node app
- **Branch:** `task-61a4a22b-delivery-evidence-db`
- **Worktree:** `/Volumes/WD1/worktrees/quinn/task-61a4a22b-delivery-evidence-db`
- **Product spec:** none; the Tasks API task description is the product contract.
- **Related measurement:** task `feb028e2`

## Ownership boundary

The natural source of truth is **database-backed derived domain state** owned by Tasks API's Postgres schema.

`TaskComment` is already the authoritative evidence history. The gate verdict is a deterministic projection of those rows. Evaluating that projection in Node requires raw comment bodies to cross the database boundary; evaluating it in Postgres lets the API receive one boolean per task. A native database function is therefore the durable boundary, not an interim cache or a second persisted gate flag.

The database function will own both:

1. the complete delivery-evidence marker vocabulary; and
2. the ordering, JSON parsing, failure, delivery-refresh, checklist, blocked, and QA-suppression rules.

TypeScript will not retain a parallel marker array or state machine. It will only batch task IDs into a query, receive `taskId + blocksQa`, attach the boolean to the in-memory rows, and map the public workflow-gate contract.

## Current behavior to preserve

For comments ordered by `createdAt ASC, id ASC`:

1. Find the most recent comment whose body starts exactly with `[lobster-state]`.
2. Extract and parse its fenced ```json` payload. Missing/malformed JSON, no state, or a non-string/blank `failureFingerprint` means delivery evidence does not block QA.
3. A later line-start `[implementer-prs]` or `[rowan-prs]` marker means a fresh Lobster pass is required, so QA remains blocked.
4. Scanning backward from the selected Lobster state, the most recent decisive evidence wins:
   - `[qa-agent-blocked]` or `[qa-agent-deferred]` suppresses the delivery-evidence block;
   - `[feature-task-progress-checklist]`, `[code-task-progress-checklist]`, `[feature-task-blocked]`, or `[code-task-blocked]` blocks QA.
5. Marker checks retain the current line semantics: leading whitespace on a line is ignored, but prose merely containing a marker is not a line-start marker.

## Database contract

Add a Prisma migration that creates:

```sql
delivery_evidence_blocks_qa(task_id uuid) RETURNS boolean
```

Properties:

- `STABLE`, `SECURITY INVOKER`, and null-safe.
- Reads only `TaskComment` rows for the supplied task, using the existing `(taskId, createdAt)` index and `id` as the deterministic tie-break.
- Returns `false` for a missing task/comment set and for malformed Lobster JSON, matching the current JavaScript behavior.
- Returns only a boolean; no comment body leaves Postgres.
- Pins `search_path` to the schema that owns both the function and `TaskComment`, resolved and verified from the catalog in the migration. This avoids the production trigger/function failure mode documented by the existing revision migrations.
- Carries a database comment naming the task and the marker/state-machine ownership contract.

The application helper will execute one batched query per fetched task batch:

```sql
SELECT ids.task_id, delivery_evidence_blocks_qa(ids.task_id) AS blocks_qa
FROM unnest(<task-id-array>::uuid[]) AS ids(task_id)
```

The database function is invoked once per task inside Postgres. The wire result is bounded to one UUID and one boolean per task.

No table, column, enum, persisted cache, or public HTTP field changes.

## Application changes

### `services/tasks-api/src/routes/tasks/_deliveryEvidence.ts`

Replace the JavaScript state machine and Prisma comment filter with:

- the typed batched raw-query helper;
- a helper that enriches fetched task rows with a private `deliveryEvidenceBlocksQa: boolean` field; and
- explicit empty-input behavior that performs no query.

This module contains no delivery-evidence marker strings after the change.

### `services/tasks-api/src/routes/tasks/_mapper.ts`

Read the private derived boolean instead of calling a comment-body interpreter. Public `workflowGates` remains byte-for-byte compatible.

### `services/tasks-api/src/routes/tasks/_summary.ts`

Remove the `comments` relation from `TASK_SUMMARY_SELECT`. The compact list query no longer joins `TaskComment` for gate derivation.

### `services/tasks-api/src/routes/tasks.ts`

For both list paths:

1. fetch task rows without delivery-evidence comments;
2. batch-load the boolean verdicts for the fetched IDs;
3. enrich rows before mapping/filtering.

The `?workflowGateOwner` narrowing loop performs one batched verdict query per candidate batch, preserving its current bounded scan and pagination behavior.

The detail route continues loading and returning the complete comment thread, but it also obtains its gate verdict from the database function. This keeps list/detail parity under one runtime rule without changing the detail response contract.

### `services/tasks-api/src/routes/tasks/_workflowProjection.ts`

Remove the marker-comment relation used only by `mapTask` and load the same database-derived gate verdict for the task. The route's existing single-task comment-derived facts remain unchanged; they are a separate narrow projection and do not reintroduce the bulk list join.

## Consistency and failure behavior

The current list path already performs revision and task reads as separate statements. The new batched verdict query preserves that consistency level; it does not add a persisted cache or a stale fallback.

A database-function/query failure fails the request through the existing error middleware. The API must not guess `false` or silently expose Ash when it cannot derive the verdict.

The helper requires a verdict row for every requested task ID. Missing rows are treated as an internal contract failure, not as an unblocked gate.

## API and client contract

No public contract changes:

- `GET /api/v1/tasks` keeps the same compact fields and workflow-gate values.
- `GET /api/v1/tasks/:id` still returns the full comment thread.
- `GET /api/v1/tasks/:id/workflow-projection` keeps its current shape.
- `workflowGateOwner` filtering and cursor behavior remain unchanged.
- ETags and revision triggers remain unchanged; `TaskComment` writes already advance both list and per-task projection revisions.

## Workflow, cron, skill, and OpenClaw boundaries

No OpenClaw, automation, cron, or skill changes are required. Fleet readers continue using the same endpoints and caches. The egress reduction is achieved entirely at the Tasks API/Postgres boundary.

The separate dispatcher pilot `cc0377bf` remains out of scope and must not compensate for this work by increasing list-route polling.

## Implementation sequence

1. Add the database function migration with schema pinning and comments.
2. Add the typed batched loader and private row enrichment.
3. Remove delivery-evidence comments from both list query shapes.
4. Rewire summary, owner-filter narrowing, detail, and compact projection mapping to consume the derived boolean.
5. Convert delivery-evidence tests from a pure JavaScript implementation test to database-backed parity tests while keeping the fixture inputs and expected verdict assertions.
6. Update Tasks system documentation with the database-owned gate derivation and operational verification query.
7. Deploy, allow normal heartbeat traffic, and capture the 24-hour `pg_stat_statements` after-state for AC5.

## Verification matrix

| AC | Verification |
|---|---|
| AC1 | Real-Postgres integration test seeds every existing delivery-evidence fixture, calls the database function, and asserts the same `blocked` verdict. A raw-query contract test proves the application receives only `taskId` and `blocksQa`. |
| AC2 | Route tests assert `TASK_SUMMARY_SELECT` and the owner-filter include contain no `comments` relation. Detail-route tests still assert the complete thread is returned. |
| AC3 | Static contract test asserts the runtime TypeScript module contains no delivery-evidence marker vocabulary/state machine; migration-backed tests exercise the database function as the only runtime implementation. The migration function body is also checked for all nine markers so deletion of a marker fails CI. |
| AC4 | Preserve the existing fixture corpus and expected booleans, including malformed/no-state, fresh-delivery, suppression, checklist, and blocked cases. Run list/detail/workflow-projection route suites plus real-Postgres integration. |
| AC5 | After production deploy, snapshot `pg_stat_statements` for the three known comment-body query variants, allow 24 hours of normal agent-heartbeat traffic, then record calls/rows deltas. Pass condition: list-route variants are absent or near zero; any remaining calls must be attributable to detail/single-task paths rather than the removed bulk list join. |

## Test commands

Planned local/CI validation:

```bash
npm test --workspace @sindustries/tasks-api -- deliveryEvidence.test.ts read-endpoints.test.ts workflow-projection.test.ts
npm run test:integration --workspace @sindustries/tasks-api -- delivery-evidence-db.integration.test.ts db-integration.test.ts workflow-projection.integration.test.ts
npm run typecheck:gate --workspace @sindustries/tasks-api
npm run prisma:validate --workspace @sindustries/tasks-api
```

The migration will also be exercised through the existing real-Postgres CI migration path.

## Risks and mitigations

### SQL/JavaScript semantic drift during migration

The current implementation uses JavaScript `startsWith`, `trimStart`, regex extraction, and `JSON.parse`. PostgreSQL regex and JSON semantics are not assumed equivalent. The fixture corpus becomes a real-Postgres test before the JavaScript implementation is removed, and edge fixtures cover malformed fences, leading whitespace, multiline markers, same-timestamp tie-breaking, and suppression precedence.

### Per-task database compute

The function moves work into Postgres. It is invoked once per task but uses `TaskComment(taskId, createdAt)`, returns one boolean, and avoids shipping bodies. The list route batches the invocations in one round trip per task batch. Before merge, an `EXPLAIN (ANALYZE, BUFFERS)` check on representative data will confirm indexed task-local scans and no all-comment-table scan.

### Search-path drift

The migration resolves and pins the owning schema from catalogs and fails if the function and table do not share exactly one schema. Integration coverage calls the function from a session whose `search_path` omits the Tasks schema.

### Verification-window ambiguity

AC5 is a post-deploy observation, not a pre-merge unit assertion. The implementation PR will carry the baseline query fingerprints and deployment SHA. Final evidence will record the exact start/end timestamps and statement-stat reset timestamp so a low count cannot be mistaken for a blind window.

## Open questions

None. The task contract selects a native Postgres function, the existing marker behavior is explicit, and no public API migration is required.
