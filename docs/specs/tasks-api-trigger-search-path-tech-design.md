---
status: draft
task_id: f6131c8e-57e1-4bab-aba4-878fc9032c50
product_spec: n/a (code task; task description is the source of truth)
shipped_pr: null
shipped_date: null
---

# tasks-api: pin the list-revision trigger function's `search_path` — tech design

## Links and delivery metadata

- Task: `f6131c8e-57e1-4bab-aba4-878fc9032c50` (`🔧 tasks-api: pin the list-revision trigger function's search_path (production write path was dead ~10h)`)
- Tasks API record: `https://tasks-api.sindustries.co.nz/api/v1/tasks/f6131c8e-57e1-4bab-aba4-878fc9032c50`
- Production incident key: `tasks-api-production-write-500-trigger-search-path-2026-12-12`
- Runbook (to be added by this change): `infra/runbooks/tasks-api-production-write-500-trigger-search-path.md` — **verified absent from the repo today** (`infra/runbooks/` currently holds only `agent-github-identity-profile-unprovisioned.md` and `github-ambient-token-override.md`), so AC5 is a deliverable of this work, not a citation of an existing file.
- Product spec: none; this code task's description and acceptance criteria are the product contract.
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-f6131c8e-trigger-search-path`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-f6131c8e-trigger-search-path`
- Repositories involved: `sindustries` only. No `.openclaw` change, no other service, no app.
- Clarification: none needed before implementation — the ACs are explicit and the defect is reproduced below. The one decision that needs a second pair of eyes is **Q1** (the literal form of the `ALTER`), and it is stated as a question rather than an assumption.

## 1. Problem

Between `2026-12-11T11:11:01Z` and `2026-12-12T09:02` NZDT, **every task, tag and task-tag write in production returned HTTP 500**, while reads and `/health` stayed green. Migration `20261210110000_add_task_list_revision` created a statement-level trigger function whose body references its table **unqualified**:

```sql
-- services/tasks-api/prisma/migrations/20261210110000_add_task_list_revision/migration.sql
CREATE OR REPLACE FUNCTION task_list_revision_bump() RETURNS TRIGGER AS $$
BEGIN
    UPDATE "TaskListRevision"                 -- unqualified
       SET "revision" = "revision" + 1, "updatedAt" = CURRENT_TIMESTAMP
     WHERE "key" = 'summary';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
```

Three triggers call it: `task_list_revision_task_trigger` (`Task`), `task_list_revision_task_tag_trigger` (`TaskTag`), and `task_list_revision_tag_trigger` (`Tag`, added by the later migration `20261211010000_add_tag_list_revision_trigger`). The function is created **without** `proconfig`, so its body resolves `"TaskListRevision"` against the **calling session's** `search_path` at fire time.

The table lives in the `tasks_api` schema. Prisma's own statements are schema-qualified by the query engine, so ordinary reads and writes of `Task` succeed; the trigger body is raw SQL and is not qualified. Any session whose `search_path` does not contain `tasks_api` therefore raises `42P01` on the trigger body, Prisma maps it to `P2021`, and the route returns 500.

## 2. Evidence gathered for this design

All of the following was re-derived in this pass against the repo and the local prodlike database (`services/tasks-api/.env` → `postgresql://postgres@localhost:7432/sindustries_prodlike?schema=tasks_api`). Every probe that touched the database ran inside a transaction that was **rolled back**; no state was changed.

### 2.1 The function is unpinned, in the right schema

```sql
select proname, coalesce(array_to_string(proconfig,','),'(none)') as proconfig, n.nspname
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where proname = 'task_list_revision_bump';
--  task_list_revision_bump | (none) | tasks_api
```

`proconfig` is empty: the function has no pinned `search_path`. The table and the function are both in `tasks_api`; only the function's *resolution* is unqualified.

### 2.2 The defect reproduces locally, with the exact production error

A session with the default `search_path` (`"$user", public`) executing one write statement against the real table:

```
BEGIN;
UPDATE tasks_api."Task" SET "title" = "title" WHERE false;
ERROR:  relation "TaskListRevision" does not exist
LINE 1: UPDATE "TaskListRevision"
               ^
CONTEXT:  PL/pgSQL function tasks_api.task_list_revision_bump() line 3 at SQL statement
ROLLBACK
```

Two properties of this reproduction matter for the fix:

- It fires on a **zero-row** statement. The triggers are `FOR EACH STATEMENT`, so *any* statement touching `Task`, `TaskTag` or `Tag` raises — which matches the incident's "every write returned 500" and its `P2021` metadata `modelName: 'Task'`.
- It is independent of the row count, of the route, and of Prisma's query shape. The trigger body is the only thing that fails.

### 2.3 The naive form of the fix does not apply, and the corrected form does

**Candidate A — the literal AC1 example, in a session whose `search_path` does not contain the schema:**

```
BEGIN;
ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;
ERROR:  function task_list_revision_bump() does not exist
ROLLBACK
```

The `ALTER` is *itself* resolved against the session's `search_path`. In a session that does not contain `tasks_api`, the unqualified function name does not resolve and the migration **fails loudly**. That is fail-closed and acceptable, but it means the migration is only safe if the migration session's `search_path` is guaranteed to contain the target schema — a property of the runner, not of the SQL.

**Candidate B — set the session path to the schema that owns the table, then capture it:**

```
BEGIN;
SET search_path = tasks_api, public;
ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;
select array_to_string(proconfig,',') from pg_proc where proname='task_list_revision_bump';
--  search_path=tasks_api, public
UPDATE tasks_api."Task" SET "title"="title" WHERE false;
UPDATE 0
ROLLBACK
```

The trigger fires and resolves the table. The write path is restored.

Candidate B hard-codes `tasks_api`. The design removes that hard-coding (Decision 2) while keeping the `FROM CURRENT` capture that AC1 asks for.

### 2.4 Why CI did not catch a ten-hour production outage

- `.github/workflows/ci.yml:312` runs the tasks-api job with `DATABASE_URL: postgresql://postgres:postgres@localhost:5432/sindustries_tasks?schema=tasks_api`.
- That job runs `prisma migrate deploy`, then `prisma:seed`, then `test:integration`. The seed **does** write tasks and task tags (`services/tasks-api/prisma/seed.js:61`, `:75`, `:101`, `:124`, `:196`, `:216`, `:252`, `:273`), so the trigger **is** exercised in CI.
- CI is green on `main` at `4633890c`, including the `tasks-api tests (unit + db integration)` check that PR #1202 passed. So in the CI session the unqualified `"TaskListRevision"` resolves, while in the production session (per the incident evidence) the session `search_path` is `"$user", public` and it does not.

The CI job therefore does **not** exercise the production session shape. That is exactly the gap AC4 names ("the CI schema must exercise the same `search_path` shape production uses, not a same-schema one"), and it is why this bug could sit on `main` and take production down. The regression test in §6 therefore pins the session `search_path` explicitly instead of inheriting whatever the ambient CI connection happens to use.

### 2.5 Where the migration runs in production

- `infra/cloud/platform/platform-migrate.mjs` runs each service's `prisma migrate deploy` with that service's own `DATABASE_URL`, taken from `PLATFORM_<TARGET>_DATABASE_URL`. Those are derived by `deriveDatabaseUrl()` in `infra/cloud/platform/platform-provision-secrets.mjs:381-399`, which strips any `schema=` parameter and appends the service's own: `?schema=tasks_api`, `?schema=budget_api`, `?schema=content_scheduler`.
- `infra/cloud/docker/tasks-api.Dockerfile:33` — the `prestart` hook deliberately does **not** run `prisma migrate deploy`; migrations are applied by the deploy workflow, before the new image serves traffic.

So a `prisma migrate deploy` re-creates the function on any environment that is rebuilt, and the repo must carry the fix — the production mitigation Lox applied is not in the repo.

### 2.6 Audit of every trigger function in the platform schemas (AC3, starting point)

```sql
select n.nspname as schema, p.proname,
       coalesce(array_to_string(p.proconfig,','),'(UNPINNED)') as proconfig
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where p.prorettype = 'trigger'::regtype
   and n.nspname in ('tasks_api','budget_api','content_scheduler')
 order by 1,2;
--  tasks_api | task_list_revision_bump | (UNPINNED)
```

Result on prodlike: **exactly one** trigger function across the three platform schemas, and it is the unpinned one. A repo-wide grep over the platform migration trees agrees — `task_list_revision_bump()` is the only `RETURNS TRIGGER` function in `services/*/prisma/migrations/`; `budget_api` and `content_scheduler` define no trigger functions at all.

## 3. Root cause, stated precisely

The function's SQL body is resolved with the **caller's** `search_path` unless the function carries its own `proconfig`. The migration that creates the function creates it in the `tasks_api` schema but leaves the body unqualified and unpinned, so the body's resolution depends on an ambient property of the connecting session that the migration does not control and the test suite does not assert.

Three independent gaps let this reach production:

1. **Creation** — the migration creates a trigger function without a pinned `search_path`.
2. **Verification** — no test asserts the write path against a session whose `search_path` excludes the table's schema; CI inherits a session that happens to resolve it.
3. **Durability** — the fix was applied to production by hand and is not in the repo, so any rebuild re-introduces it.

The fix must close all three.

## 4. Decisions

**D1 — Pin the function, not the session.** The fix is `ALTER FUNCTION … SET search_path`, which makes the trigger body's resolution independent of the connecting session. This is the same mechanism that restored production (`revision` advanced `0 → 7` after Lox's `ALTER FUNCTION … SET search_path FROM CURRENT`), and it is the only fix that holds under any pooler, proxy, or session-shape difference between environments.

**D2 — Capture the path dynamically; never hard-code the schema.** The migration resolves the schema that owns `"TaskListRevision"` from the catalog and makes it the transaction-local `search_path` before the `FROM CURRENT` capture:

```sql
-- Resolve the schema that owns "TaskListRevision" (never hard-coded) and make
-- it this transaction's search_path, so the capture below is meaningful.
SELECT set_config(
  'search_path',
  (SELECT format('%I, public', n.nspname)
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'TaskListRevision'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    LIMIT 1),
  true);

-- Pin the trigger function's search_path to the session's, captured now.
ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;
```

`set_config(…, true)` is transaction-local, so it cannot leak into later migrations on a reused connection. The `ALTER` still uses the literal `FROM CURRENT` form AC1 asks for, and the captured value is the environment's own schema rather than a hard-coded name — correct in production, staging and prodlike without a per-environment edit.

**D3 — Assert the pin in the same migration.** A migration that silently captures the wrong path would restore a broken write path in production while reporting success. The migration ends with a post-condition that raises if the function is unpinned or if the captured path does not resolve the table:

```sql
DO $$
DECLARE v_cfg text; v_reg regclass;
BEGIN
    SELECT array_to_string(p.proconfig, ',') INTO v_cfg
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname = 'task_list_revision_bump' AND n.nspname = current_schema();
    IF v_cfg IS NULL OR v_cfg NOT LIKE '%search_path=%' THEN
        RAISE EXCEPTION 'task_list_revision_bump() is not pinned to a search_path (proconfig=%)',
            coalesce(v_cfg, '(null)');
    END IF;
    -- The pinned path must actually resolve the table the body updates.
    SELECT to_regclass('"TaskListRevision"') INTO v_reg;
    IF v_reg IS NULL THEN
        RAISE EXCEPTION 'pinned search_path does not resolve "TaskListRevision" (search_path=%)',
            current_setting('search_path');
    END IF;
END $$;
```

**D4 — Make the audit repeatable, not a one-off.** AC3 asks for an audit of every trigger function in the platform schemas. A manual audit is worth nothing after the next migration adds a trigger. The plan adds a repo script (`scripts/check-trigger-search-path.mjs`) that runs the §2.6 query against a platform database and exits non-zero when any trigger function is unpinned, plus a CI step that runs it against the CI database. The same script is the local runbook for the audit.

**D5 — The regression test pins the session shape (AC4).** The test must fail on today's `main` and pass after the fix, so it cannot inherit the ambient CI session. It creates a fixture schema with the same trigger shape, pins it with the same SQL, opens a **new** session whose `search_path` is `"$user", public` and whose statements are schema-qualified (the shape production has), and asserts the write path succeeds. It also keeps a negative control: the same write **without** the pin must raise `42P01`, proving the test can detect the defect rather than merely passing.

## 5. Implementation plan

File scope, all on branch `task-f6131c8e-trigger-search-path`:

1. **New migration** `services/tasks-api/prisma/migrations/20261212090000_pin_task_list_revision_search_path/migration.sql` — the D2 + D3 SQL above, with a header comment naming the incident key `tasks-api-production-write-500-trigger-search-path-2026-12-12`, the original migration it repairs, and the rule that `20261210110000_add_task_list_revision` must never be edited (its checksum is already applied in every environment).
2. **New audit script** `scripts/check-trigger-search-path.mjs` — runs the §2.6 query, prints every trigger function with its `proconfig`, exits `1` if any trigger function in `tasks_api`, `budget_api` or `content_scheduler` is unpinned. Read-only.
3. **CI step** in `.github/workflows/ci.yml` (the `tasks-api-tests` job, after `prisma:migrate`) that runs the audit script against the CI database and fails the job on an unpinned trigger function.
4. **Regression test** `services/tasks-api/test/triggerSearchPath.integration.test.ts` — the AC4 fixture described in §6.
5. **Runbook** `infra/runbooks/tasks-api-production-write-500-trigger-search-path.md` — the incident, the root cause, the audit query, the mitigation, the permanent fix, and the rollback (AC5).
6. **Docs** — `docs/systems/tasks.md` gains a short note that tasks-api trigger functions are pinned to a `search_path` and that the audit script guards it.

Explicitly **not** in scope: changing `20261210110000_add_task_list_revision` (checksum), changing the trigger function's semantics or the revision scheme, touching `budget_api` or `content_scheduler` schemas (the audit found nothing to fix there), or touching the API's request handling.

### Ownership boundary check

The natural source of truth here is **database-backed domain data**: the durable list revision and the trigger that maintains it. The fix belongs in the migration that owns the schema, not in application code, not in a deploy script, and not in a runtime guard. The audit script is a **repo/CI boundary** artifact, not a runtime one — it must never be on the write path. No UI-local state, no API-owned contract change, no shared-package change, and no `.openclaw` change. The durable solution is the one migration plus one guard; there is no interim shim to justify, because the durable shape is about as cheap as the alternative — one migration file, one read-only script, one CI step, one test.

### `.openclaw` boundary notes

None. The change is entirely inside `Stoffer-Industries/sindustries`. The production mitigation Lox applied is **not** to be re-applied or altered by this work; the migration must be a no-op against an already-pinned function (AC2).

## 6. Test plan and AC-by-AC verification matrix

| AC | What must hold | Verification | Layer |
|---|---|---|---|
| AC1 | A **new** migration pins `task_list_revision_bump()`'s `search_path`; the applied migration `20261210110000` is untouched. | The new migration directory exists with the D2 SQL; `git diff --stat origin/main -- services/tasks-api/prisma/migrations/20261210110000_add_task_list_revision/` is empty; after `prisma migrate deploy` against a fresh DB, `select proconfig from pg_proc where proname='task_list_revision_bump'` returns a `search_path=` entry. | migration + catalog assertion |
| AC2 | The migration is idempotent; re-running `prisma migrate deploy` leaves the function pinned and does not error. | Apply the migration twice against the same database and assert no error, `proconfig` unchanged, and the post-condition DO block passing on the second run. | integration |
| AC3 | Every trigger function in `tasks_api`, `budget_api`, `content_scheduler` is audited; anything found is fixed the same way; the audit is repeatable. | `scripts/check-trigger-search-path.mjs` exits `0` against the CI database; the CI step fails the build when a trigger function is unpinned (proved by running the script against the unpinned prodlike state, which exits non-zero — the same query in §2.6 already returns `(UNPINNED)` for `task_list_revision_bump` today). | script + CI gate |
| AC4 | A regression test creates the trigger shape (statement-level trigger + unqualified body) against a schema-qualified datasource and asserts the write path works — with production's session shape, not a same-schema one. | `services/tasks-api/test/triggerSearchPath.integration.test.ts`: (a) create a fixture schema + table + statement-level trigger with an unqualified body; (b) **negative control** — a write from a session with `search_path = "$user", public` raises `42P01`; (c) apply the pin; (d) the same write from the same session shape now succeeds and the fixture counter advances; (e) drop the fixture schema. The test's connection string is built by stripping `?schema=` from `DATABASE_URL` so the session shape is explicit and does not depend on the CI ambient search_path. | integration (vitest, `vitest.integration.config.ts`) |
| AC5 | The evidence names the incident key `tasks-api-production-write-500-trigger-search-path-2026-12-12` and the runbook `infra/runbooks/tasks-api-production-write-500-trigger-search-path.md`. | The runbook file exists at that path with the incident key in its title and body; the migration header comment carries the same key. | file + doc review |

**E2E coverage.** No user-visible or app-flow behaviour changes: the write path was broken, and the fix restores the behaviour the API already documents. An E2E test through the Tasks app would exercise a task write, but it would pass or fail on the *ambient* session shape rather than on the pinned function, so it cannot discriminate the fix — the integration test in AC4 is the layer that does. Recorded here rather than silently skipped, per the tech-design convention.

**No changes to** `services/tasks-api/src/**`, so the typecheck baseline (`services/tasks-api/typecheck-baseline.json`) must not move; the change is migration + script + test + docs.

## 7. Risks and open questions

**Q1 — Is the literal `FROM CURRENT` form acceptable, or must the migration set the path first?**
AC1's example is `ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;`. §2.3 shows that form **fails to apply** in a session whose `search_path` does not contain `tasks_api`, and captures a useless path in one where the name resolves only by luck. The design's D2 keeps the literal `FROM CURRENT` capture but first makes the session path correct and environment-derived. If Quinn prefers the bare one-liner, the migration must additionally assert (D3) that the captured path resolves `"TaskListRevision"` — otherwise a bad capture ships silently. **Please rule on this: bare one-liner + assertion, or the D2 two-step.** My recommendation is D2, because it is the only form that is correct regardless of what the migration runner's session looks like.

**Q2 — Why does the CI session resolve the table when the production session does not?**
§2.4 shows the difference is real and that CI is not a faithful reproduction. The likely candidates are the connection mode (a pooler or proxy that drops a session-level `SET`) and the effective role's default `search_path`. This does **not** change the fix — D1 makes the trigger body's resolution independent of the session either way — but it does decide where the audit script runs and whether other services sharing the same Neon database are exposed. **Lox owns this answer** (they hold the production-side evidence); I will not guess it in the implementation.

**Q3 — Should the audit script be a CI gate on every PR, or a scheduled job?** A CI gate is cheap (one query) but touches the shared `ci.yml`. A scheduled job misses the window that matters. Recommendation: CI gate on the `tasks-api-tests` job, where the database already exists.

**Risk — the migration runs in every environment, including prodlike and staging.** The D3 post-condition makes a bad capture fail the deploy loudly instead of leaving a broken write path in production. That is the intended trade: a failed deploy with a clear error is much cheaper than a silent ten-hour write outage.

**Risk — `ALTER FUNCTION … SET search_path FROM CURRENT` on an already-pinned function** (production, post-mitigation) rewrites `proconfig` to the migration session's path. If that session's path were wrong, the production mitigation would be undone. D2 makes the captured path environment-derived and D3 asserts it resolves the table, so the rewrite is safe; the deploy is still a write to production, and it is sequenced the same way as every other migration in this repo.

## 8. Rollback

`ALTER FUNCTION task_list_revision_bump() RESET search_path;` restores the previous (unpinned) state. The migration is additive — it creates no table, no trigger, and no data — so a down-migration is not required by the repo's migration model; the rollback is the `RESET` statement, documented in the runbook.
