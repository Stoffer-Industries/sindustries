---
status: draft
task_id: bd3fafe0-43f5-433e-a57d-467afcb989c1
product_spec: n/a (code task; the task description is the source of truth)
shipped_pr: null
shipped_date: null
---

# Qualify the weekly-analytics raw relation — tech design

## Links and delivery metadata

- Task: `bd3fafe0-43f5-433e-a57d-467afcb989c1` (`💻 tasks-api: qualify the weekly-analytics raw relation (production GET /feature-task-analytics/weekly 500s)`)
- Tasks API record: `https://tasks-api.sindustries.co.nz/api/v1/tasks/bd3fafe0-43f5-433e-a57d-467afcb989c1`
- Incident key: `tasks-api-feature-task-analytics-500-unqualified-relation-2026-12-12`
- Runbook (to be added by this task): `infra/runbooks/tasks-api-unqualified-relation-search-path-2026-12-12.md`
- Product spec: none; this code task's description and acceptance criteria are the product contract.
- Repository: `Stoffer-Industries/sindustries` (only repository involved)
- Branch: `task-bd3fafe0-analytics-relation`
- Worktree: `/Volumes/WD1/worktrees/quinn/task-bd3fafe0-analytics-relation`
- `.openclaw` changes needed: **none.** No new cron, no workflow, no agent skill, no config. The fix is a code change plus a repo lint script; the only operational step is the normal production deploy, which the platform deploy workflow already owns.

## Problem statement

`GET /api/v1/feature-task-analytics/weekly` returns **HTTP 500 in production** since the `2026-12-12T04:12:25Z` deploy window:

```
PrismaClientKnownRequestError: Invalid `prisma.$queryRaw()` invocation:
  Raw query failed. Code: `42P01`.
  Message: `relation "FeatureTaskAnalyticsEvent" does not exist`
  at async fetchWeeklyAnalyticsCounts (/app/services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts:12:16)
  at async Promise.all (index 0)
  at async /app/services/tasks-api/src/routes/featureTaskAnalytics.ts:406:44
```

Observed at `2026-12-12T04:12:25Z` and `2026-12-12T04:20:18Z`. `/health` is 200 on all four surfaces; the failure is route-scoped.

**Root cause.** `services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts:25` names the relation **unqualified**:

```sql
LEFT JOIN "FeatureTaskAnalyticsEvent" e
```

An unqualified relation name is resolved through the Postgres **session** `search_path`. The DSN's `?schema=tasks_api` tells **Prisma** which schema to qualify its own model queries with; it does **not** set the Postgres session `search_path`. Production's session path is `"$user", public` (established by task `f6131c8e`), so the relation cannot be resolved. The table is **not** missing: the daily migration-drift check reports `tasks-api | neon | tasks_api | clean`, and migration `20260726080000_add_feature_task_analytics_events` is applied in production.

This is the same defect class as `e8427ad2` (`fix(tasks-api): qualify the projection's relation and cast its uuid`), which shipped in the `3cadab5b` deploy and fixed `"TaskComment"` in `services/tasks-api/src/routes/tasks/_workflowProjection.ts`. That fix qualified the projection's relation through `schemaNameFromDatabaseUrl` (`services/tasks-api/src/lib/schemaPreflight.ts`) and added an integration test that pins the production `search_path` shape. **This query was missed** — the audit at `origin/main` `3cadab5b` returns exactly one remaining unqualified raw relation across all three platform services, and it is this one:

```
git grep -nE '(FROM|JOIN) "[A-Z][A-Za-z]+"' origin/main -- \
  'services/tasks-api/src/**' 'services/budget-api/src/**' 'services/content-scheduler-api/src/**'
→ services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts:25:    LEFT JOIN "FeatureTaskAnalyticsEvent" e
```

**Why it was invisible until now.** The unit suite mocks the Prisma client, so the SQL is never executed, and local/CI sessions resolve the unqualified name. Exactly as with `e8427ad2`, only a test that pins the *production* session shape can see this.

## Assumptions

1. The production session `search_path` is `"$user", public` and is not changed by the deploy; this is the shape `f6131c8e` established and `e8427ad2` pinned in an integration test.
2. `schemaNameFromDatabaseUrl(process.env.DATABASE_URL)` returns the same schema Prisma uses for `featureTaskAnalyticsEvent` (the `tasks_api` schema in production, `public` when the DSN carries no `?schema=`). The projection relies on this identity already; this design reuses the same authority rather than introducing a second one.
3. `fetchWeeklyTerminalSummaries` is unaffected: it uses the Prisma model API (`prisma.featureTaskAnalyticsEvent.findMany`), which Prisma qualifies itself. Only the raw `LEFT JOIN` in `fetchWeeklyAnalyticsCounts` is in scope.
4. The route's shape, response contract, and auth gate are unchanged. This is a defect fix, not a contract change.
5. `tasks_api` is the schema in production, but the fix must not hard-code it: local, CI, and staging DSNs differ, and a hard-coded name would break the next environment.

## Scope

### In scope

- Qualify the relation in `services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts` using `schemaNameFromDatabaseUrl` from `services/tasks-api/src/lib/schemaPreflight.ts`, defaulting to `public`, never a hard-coded schema name (AC1).
- Add a real-database integration test that pins the production session shape and runs the real weekly-count query in it, with a negative control proving the unqualified form still raises `42P01` in that session (AC2).
- Add a repeatable, read-only repo audit that lists every unqualified quoted relation name in raw SQL across `tasks-api`, `budget-api` and `content-scheduler-api`, and fails CI when the list is non-empty (AC3).
- Add the incident key and the runbook named in AC4 (AC4).
- Post the deployed SHA on the task so Lox can verify the route in production (AC5).

### Out of scope

- Any change to the route, its response shape, its auth gate, or its query semantics.
- Any change to the `FeatureTaskAnalyticsEvent` model, its migration, or the data.
- `fetchWeeklyTerminalSummaries` and every other Prisma-model query in the same file (Prisma qualifies those itself).
- The `e8427ad2` projection fix, which is shipped and separately verified.
- The `f6131c8e` incident record; Lox owns verification and closure.
- Broader search-path hardening of the platform (e.g. setting `search_path` on the Prisma session). That is a platform-wide change with its own blast radius and belongs in its own task; this design deliberately fixes the one defective query and makes the next one detectable.

## Ownership boundary check

The natural source of truth is **database-backed Tasks domain data**, owned by `services/tasks-api`. The analytics read stays in `services/tasks-api`; no other service gains or loses an API, no new database table or model is created, and no queue, cron, worker or external integration is introduced. The only cross-surface addition is a repo-level read-only lint script (AC3), which owns no data and writes nothing.

Per `docs/ARCHITECTURE.md`, nothing in this design adds an API route, a database table/model, a queue, a cron, a worker, an external integration, or a cross-service dependency, so the service-boundary guardrail is satisfied by construction: the fix lands entirely inside the service that already owns the data.

The schema name is read from the service's own datasource configuration through the existing `schemaPreflight.ts` helper — the same authority Prisma uses. That is deliberate: a hard-coded schema name would be a second source of truth that silently breaks in the next environment, and the audit in AC3 exists precisely so the class of defect cannot land silently again.

## Implementation plan

### Milestone 1 — qualify the relation (AC1)

In `services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts`:

1. Import `schemaNameFromDatabaseUrl` from `./schemaPreflight.ts`.
2. Add a `tasksSchemaName()`-equivalent resolver local to this module, mirroring `_workflowProjection.ts`: read `schemaNameFromDatabaseUrl(process.env.DATABASE_URL)`, fall back to `public`, and refuse an unsafe value with the same identifier guard (`/^[A-Za-z_][A-Za-z0-9_$]*$/`) so a hostile or malformed `DATABASE_URL` cannot inject SQL into the qualified name.
3. Build the qualified relation as a `Prisma.Sql`/`Prisma.raw` fragment: `"${schema}"."FeatureTaskAnalyticsEvent"`.
4. Replace the `LEFT JOIN "FeatureTaskAnalyticsEvent" e` clause with that fragment.

**Reuse, not duplication.** `_workflowProjection.ts` already exports `tasksSchemaName()` and `taskCommentRelation()`. The projection's resolver lives in a route module; the analytics query lives in a lib module that the route imports. Two reasonable shapes:

- (a) Move the resolver into `services/tasks-api/src/lib/schemaPreflight.ts` (where the schema authority already lives) and have both call sites import it — one source of truth, no behaviour change for the projection.
- (b) Duplicate the 6-line resolver in the analytics lib.

**Decision: (a).** The schema-name resolver is a platform fact about the datasource, and `schemaPreflight.ts` is already the module that owns "what schema does Prisma use?". Option (b) creates two copies of a security-relevant guard (the identifier regex), which is exactly the duplication the reviewer should not have to police. Option (a) is a strictly smaller diff at the call site and leaves `_workflowProjection.ts`'s public exports intact by re-exporting from the shared module. The AC wording ("the same authority `e8427ad2` used: `schemaNameFromDatabaseUrl` from `services/tasks-api/src/lib/schemaPreflight.ts`") is satisfied either way; (a) satisfies it with one implementation.

Milestone 1 is independently mergeable: it fixes the production 500 by itself.

### Milestone 2 — regression test (AC2)

Add `services/tasks-api/test/feature-task-analytics.integration.test.ts`, mirroring `services/tasks-api/test/workflow-projection.integration.test.ts`:

1. Seed one `FeatureTaskAnalyticsEvent` row in the `terminal_summary` event type (and one `gate_failure` row) so the counts are non-zero and a wrong bucket boundary cannot pass silently.
2. Positive test: open a transaction, `SET LOCAL search_path TO "$user", public` — production's shape — and call the real `fetchWeeklyAnalyticsCounts` with a bucket covering the fixture. Assert it returns the expected counts. This is the test that would have caught today's 500.
3. Negative control: in the same pinned session, run the **unqualified** form (`SELECT 1 FROM "FeatureTaskAnalyticsEvent" LIMIT 1`) and assert it raises `42P01`. Without this, the positive test cannot distinguish "fixed" from "the ambient session happened to resolve the name" — the failure mode that let `e8427ad2`'s defect survive a ten-hour outage (`f6131c8e`).
4. Authority test: assert the resolved schema equals `schemaNameFromDatabaseUrl(process.env.DATABASE_URL)` (or `public` when absent) and matches the identifier guard — so a future hard-coded schema name fails the test.

The file belongs to the `npm run test:integration --workspace services/tasks-api` step in the existing `tasks-api tests (unit + db integration)` CI job, which already provisions Postgres 16, applies migrations, seeds, and runs the projection's integration test.

### Milestone 3 — repeatable audit (AC3)

Add `scripts/check-no-unqualified-raw-relation.mjs`:

- Read-only. Scans tracked source under `services/tasks-api/src/**`, `services/budget-api/src/**`, `services/content-scheduler-api/src/**` for raw SQL that names a quoted, capitalised relation **unqualified** — i.e. `FROM "X"` / `JOIN "X"` with no `schema.` prefix.
- Prints every offender with `file:line` and exits `1` when the list is non-empty; exits `0` when it is empty. Exit `2` on IO/invocation error, matching the existing `scripts/check-*.mjs` convention (`scripts/check-no-absolute-paths.mjs`, `scripts/check-no-legacy-approval-marker.mjs`).
- Add a unit test under `scripts/test/` (the pattern used by `scripts/check-no-absolute-paths.test.mjs`), covering at least: a clean fixture, an offender fixture, and the schema-qualified negative case (`FROM "tasks_api"."TaskComment"` must not be flagged).
- Wire it into `.github/workflows/ci.yml` as a step in the existing repo-lint job that already runs `node scripts/check-no-absolute-paths.mjs`, so the check is unconditional on every PR.

**Detection rule care.** The regex must not fire on:
- schema-qualified names (`"tasks_api"."TaskComment"`);
- non-relation quoted identifiers (column aliases, string literals, `"$user"`);
- TypeScript/JavaScript strings that merely mention a table name in a comment.

A naive `/FROM\s+"[A-Z]"/` over source files will produce false positives on comments and on generated Prisma code. The script scans only `src/**` (never `generated/**`) and skips comment lines. **The exact rule and its allow-list must be pinned by the script's own tests**, because a detector that cannot fail is not a detector — that is the lesson of `e8427ad2` and `f6131c8e`.

**Audit result today:** exactly one offender (`featureTaskAnalyticsQuery.ts:25`). After Milestone 1 the script must report **zero**.

### Milestone 4 — incident key, runbook, deployed SHA (AC4, AC5)

- Add `infra/runbooks/tasks-api-unqualified-relation-search-path-2026-12-12.md`: the failure signature (`42P01`, `PrismaClientKnownRequestError`, `P2010`), why the table is present while the relation is not resolvable (session `search_path` vs Prisma's `?schema=`), the audit command to find the next offender, the negative-control shape, and the verification command (a **200 with a body** from the authenticated route — never a `/health` 200).
- State the incident key `tasks-api-feature-task-analytics-500-unqualified-relation-2026-12-12` in the task description and in the PR body so the incident record, the runbook and the PR are cross-referenceable.
- After the deploy lands, post the deployed SHA as a task comment (AC5). Lox then verifies the route in production and closes the incident.

## Test plan

### Acceptance-criterion verification matrix

| AC | Criterion (verbatim intent) | Planned verification | Evidence |
|-----|---------------------------|---------------------|----------|
| AC1 | Qualify the relation with `schemaNameFromDatabaseUrl` from `schemaPreflight.ts`, default `public`, never hard-coded; the `LEFT JOIN` resolves the same way the projection's does | (a) Unit test on the resolver: returns the DSN schema, falls back to `public`, rejects an unsafe identifier; (b) integration test running the **real** weekly-count query in a production-shaped session; (c) `git grep -nE '(FROM\|JOIN) "[A-Z][A-Za-z]+"'` over the three services returns zero rows | `services/tasks-api/test/feature-task-analytics.integration.test.ts`, `services/tasks-api/test/featureTaskAnalyticsQuery.test.ts` |
| AC2 | Regression test pinning production's session shape, running the real query in it, with a negative control proving the unqualified form still raises `42P01` in that session | Positive test + negative control + authority test in the same file; the negative control is asserted to be non-null and to carry SQLSTATE `42P01` | `services/tasks-api/test/feature-task-analytics.integration.test.ts` (CI job `tasks-api tests (unit + db integration)`) |
| AC3 | A repeatable read-only check listing every unqualified quoted relation in raw SQL across the three services; after AC1 the answer is zero | `scripts/check-no-unqualified-raw-relation.mjs` exits `0` on the fixed tree and `1` on a seeded offender; its own unit tests pin the rule and the allow-list; wired into CI | `scripts/check-no-unqualified-raw-relation.mjs`, `scripts/test/check-no-unqualified-raw-relation.test.mjs`, `.github/workflows/ci.yml` step |
| AC4 | Incident key and runbook named in the task description / PR body | Files exist at the named path with the named key in the body; the PR body repeats the key and the runbook path | `infra/runbooks/tasks-api-unqualified-relation-search-path-2026-12-12.md`, PR body, task description |
| AC5 | After the deploy lands, post the deployed SHA; Lox verifies in production with a 200-with-body and closes | Deploy SHA posted as a task comment; Lox's production verification recorded on the task | Task comment on `bd3fafe0` after deploy |

### End-to-end coverage

**AC1/AC2/AC3 have no user-visible or app-flow surface of their own** — they are a query-qualification fix plus a lint rule. There is no browser flow for a Postgres `search_path`. The highest-fidelity end-to-end proxy available is the **real-database integration test running the real route handler against a Postgres session pinned to production's `search_path`** — which exercises the same code path the production route takes (`featureTaskAnalytics.ts` → `fetchWeeklyAnalyticsCounts` → the qualified `LEFT JOIN`), without a browser.

A full HTTP-level E2E (supertest against the app with a production-shaped session) is **disproportionate here**: the route is auth-gated, the defect is below the HTTP layer, and the integration test already pins the exact session shape that makes the difference. The route-level proof is deliberately left to Lox's production verification under AC5 (a 200 with a body), which is a real end-to-end observation rather than a synthetic one. **Reason recorded per the tech-design requirement**: no E2E for AC1–AC3 beyond the real-DB integration test; AC4/AC5 are documentation and process, verified by the artifact existing and the deployed SHA being posted.

### Validation commands

```
npm test --workspace services/tasks-api                      # unit
npm run prisma:migrate --workspace services/tasks-api        # DB integration
npm run test:integration --workspace services/tasks-api      # real-DB integration (AC2)
node scripts/check-no-unqualified-raw-relation.mjs            # AC3 audit — must print zero
node --test scripts/test/check-no-unqualified-raw-relation.test.mjs
```

## Risks and open questions

| # | Risk / question | Mitigation / status |
|---|-----------------|--------------------|
| R1 | Milestone 1 changes `schemaPreflight.ts` (moving the resolver) — the projection's own fix must not regress | The projection's exported `tasksSchemaName()`/`taskCommentRelation()` keep their signatures; the projection's existing integration test is the regression guard and must stay green |
| R2 | The AC3 detector could false-positive on comments, generated code, or non-relation identifiers, making CI noise that gets suppressed | Detector scans only `src/**` of the three services, skips comments and generated output, and its rule is pinned by its own tests; the seeded-offender case must exit `1` |
| R3 | The detector could also be too narrow and miss the next offender (e.g. lowercase or backticked names) | Rule covers `FROM`/`JOIN` with a quoted capitalised identifier, which is the shape the class of defect takes; AC3's contract is "the next one cannot land silently", not a full SQL parser. Widening is a follow-up if a real offender slips through |
| R4 | Production deploy timing is outside Rowan's control; the 500 stays live until then | The runbook (AC4) makes the incident legible, and the task description already names the incident key; nothing else can shorten the exposure — there is no DB-side mitigation for an unqualified application query |
| R5 | The route is auth-gated, so unauthenticated probes return 401 and cannot distinguish "fixed" from "still broken" | Verification must use an **authenticated** call returning 200 **with a body**; a `/health` 200 proves nothing. Stated in the runbook and in AC5 |
| Q1 | Should the platform set the session `search_path` to Prisma's schema globally instead of qualifying each raw query? | **Out of scope for this task.** It is a platform-wide change with a larger blast radius (it would alter resolution for every session in every service). It deserves its own task; this design fixes the one defective query and adds the detector. Open question for Quinn — raised, not decided here |
| Q2 | Should the audit script also cover other services or repo areas (e.g. `apps/`, `content-scheduler` scripts outside `src/`)? | The task names exactly the three services' `src/**` trees, which is where the audit found exactly one offender. Widening is cheap to do later; narrowing further would break AC3's intent. Left as-is per AC3's wording |

## Open questions

1. **Q1 above** — a platform-wide session `search_path` change versus per-query qualification. This task does per-query qualification only; a platform-wide decision is Quinn's.
2. Does the weekly-analytics route need a **user-visible** notification while it is broken (a banner in the Factory Retro output rather than silently reporting zero weekly counts)? The retro currently "runs without its weekly counts" — a silent partial result. Out of scope here (no UI change), flagged for the retro owner.

## Next step

Quinn approves the structured `tech_design` approval on task `bd3fafe0`. On approval: implement Milestones 1–4 on branch `task-bd3fafe0-analytics-relation`, open a **draft** PR, and post `[implementer-prs] <url>` when it is ready for review.
