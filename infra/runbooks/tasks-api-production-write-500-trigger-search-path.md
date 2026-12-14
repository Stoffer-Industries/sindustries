# Runbook: tasks-api production writes return HTTP 500 — trigger function `search_path`

- **Incident key:** `tasks-api-production-write-500-trigger-search-path-2026-12-12`
- **Service:** `tasks-api` (schema `tasks_api`)
- **Severity:** high — every task, tag and task-tag **write** failed; reads and `/health` stayed green
- **Window:** `2026-12-11T11:11:01Z` → `2026-12-12T09:02` NZDT
- **Task:** `f6131c8e-57e1-4bab-aba4-878fc9032c50` (repo fix), `sindustries_tasks_api` (production mitigation)
- **Migration that introduced it:** `20261210110000_add_task_list_revision` (and `20261211010000_add_tag_list_revision_trigger`)

## Symptom

Every write to `/api/v1/tasks` (and to tags and task tags) returned **HTTP 500**, while
reads and `/health` stayed green — so the incident was misread as transient for five
cron cycles.

Server log `2026-12-11T16:53:03Z`:

```
PrismaClientKnownRequestError: Invalid prisma.task.update() invocation:
The table 'TaskListRevision' does not exist in the current database
    at src/routes/tasks.ts:952
  code: 'P2021'
  meta: { modelName: 'Task', table: 'TaskListRevision' }
```

The durable list revision stayed frozen at `0` with `updatedAt = 2026-12-11T11:11:01.759Z`
— the second the trigger was installed — proving the write path never ran once.

## Root cause

`20261210110000_add_task_list_revision` created the statement-level trigger function
with an **unqualified** table reference and **no pinned `search_path`**:

```sql
CREATE OR REPLACE FUNCTION task_list_revision_bump() RETURNS TRIGGER AS $$
BEGIN
    UPDATE "TaskListRevision"                      -- unqualified
       SET "revision" = "revision" + 1, "updatedAt" = CURRENT_TIMESTAMP
     WHERE "key" = 'summary';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
```

A function body is resolved against the **calling session's** `search_path` unless the
function carries its own `proconfig`. The table lives in the `tasks_api` schema. The
DSN's `schema=tasks_api` tells **Prisma** which schema to use — it does **not** set the
**Postgres session** `search_path`, which in production is `"$user", public`. The
trigger therefore raised `42P01` ("relation \"TaskListRevision\" does not exist") on
every statement that touched `Task`, `TaskTag` or `Tag`, and Prisma mapped it to
`P2021` → HTTP 500.

Because the triggers are `FOR EACH STATEMENT`, **even a zero-row statement** fires them —
so the failure was total, not partial.

## Audit query (read-only)

List every trigger function in the platform schemas and show whether it pins its
`search_path`:

```sql
select n.nspname as schema,
       p.proname,
       coalesce(array_to_string(p.proconfig, ','), '(UNPINNED)') as proconfig
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where p.prorettype = 'trigger'::regtype
   and n.nspname in ('tasks_api', 'budget_api', 'content_scheduler')
 order by 1, 2;
```

`(UNPINNED)` in `proconfig` is the finding. The repo carries this audit as a script and
as a CI gate:

```bash
DATABASE_URL=postgresql://...?schema=tasks_api node scripts/check-trigger-search-path.mjs
```

The script is read-only and exits `1` when any trigger function in `tasks_api`,
`budget_api` or `content_scheduler` is unpinned.

## Mitigation (applied to production by hand, 2026-12-12)

```sql
ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;
```

Run as the `sindustries_tasks_api` role, transactionally, with the failing UPDATE proved
inside the transaction before COMMIT. Verified afterwards: `POST /api/v1/tasks` → 201,
`PATCH .../status` → 200, revision advanced `0 → 7`.

**This mitigation is not in the repo.** The deploy pipeline runs `prisma migrate deploy`
against the platform schemas on every production deploy, so a rebuild — or any fresh
environment — re-introduced the bug. That is what the repo fix below closes.

## Permanent fix (in the repo)

Migration `20261215010000_pin_task_list_revision_search_path` carries the fix:

1. resolve the schema that owns `"TaskListRevision"` **from the catalog** (never
   hard-coded) and make it the transaction's `search_path`;
2. `ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;` — the same
   `FROM CURRENT` capture as the mitigation, so it is correct in production, staging and
   prodlike;
3. a post-condition `DO` block that **raises** if the function is left unpinned or if
   the captured path does not resolve `"TaskListRevision"` — a bad capture fails the
   deploy loudly instead of restoring a broken write path silently.

The already-applied migration `20261210110000_add_task_list_revision` must **not** be
edited: its checksum is recorded in every environment and a changed checksum fails
`prisma migrate deploy`.

## Verification

### Without a database shell — one authenticated GET (the path that works from a laptop)

The SQL checks below need a Postgres shell, and `fly ssh console` is blocked from
operator laptops. That left the runbook with a verification path that an
on-call engineer could not actually run.

There is a second read-back that needs **no database shell, no `fly ssh`, no
`DATABASE_URL`** — one authenticated API GET. The durable list revision is
published in the `ETag` of the task list response.

The trigger bumps `TaskListRevision` on every statement that touches `Task`,
`TaskTag` or `Tag`. `GET /api/v1/tasks` reads that one row and puts its value
into the list validator:

```
W/"<contract-version>-<revision>-<policy-hash>-<query-hash>"
```

so the **second field is the revision**. Read it directly:

```bash
rev() {
  curl -sS -D - -o /dev/null --max-time 25 \
    -H "Authorization: Bearer $TASKS_API_TOKEN" \
    'https://tasks-api.sindustries.co.nz/api/v1/tasks?limit=1' \
    | sed -n 's/.*tasks-summary-v2-\([0-9][0-9]*\)-.*/\1/p'
}
rev
```

Live read-back against production, `2026-12-14T14:07Z`:

```
$ curl -sS -D - -o /dev/null -H "Authorization: Bearer $TASKS_API_TOKEN" \
    'https://tasks-api.sindustries.co.nz/api/v1/tasks?limit=1' | grep -i '^etag:'
etag: W/"tasks-summary-v2-544-f10f9947294dd3d4-5f9f752df23070a5"
```

Revision **544**, not `0` — the trigger fires in production. That is the
difference between this defect and a healthy one: during the incident the
revision was **frozen at `0`**, with `updatedAt` equal to the second the
trigger was installed, because the trigger body raised `42P01` before it could
bump the row.

To check the write path end to end without a shell — read the revision, make
one write, read it again:

```bash
before=$(rev)
curl -sS -o /dev/null -w '%{http_code}\n' -X POST \
  -H "Authorization: Bearer $TASKS_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"trigger read-back probe"}' \
  'https://tasks-api.sindustries.co.nz/api/v1/tasks'
after=$(rev)
echo "revision $before -> $after"
```

If `after` is greater than `before`, the trigger fired. If the revision did not
move, the trigger did not run — go back to the `pg_proc` audit below.

Two caveats worth knowing before you rely on this:

- **The revision is global.** Any concurrent write to a task, tag or task tag
  bumps it too, so an advance proves *a* write path fired, not that your
  specific write was the one that fired it. The write's own status code is the
  attribution; the revision is the positive confirmation that the trigger ran.
- **The token is a Tasks API service credential, not a database credential.**
  No database secret is involved in this read-back.

### With a database shell — the SQL checks

```sql
-- 1. the function is pinned
select array_to_string(proconfig, ',')
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where p.proname = 'task_list_revision_bump' and n.nspname = 'tasks_api';
--  search_path=tasks_api, public

-- 2. the write path works from a production-shaped session
begin;
set search_path to "$user", public;
update tasks_api."Task" set "title" = "title" where false;   -- must succeed
rollback;

-- 3. the revision advances
select "revision", "updatedAt" from tasks_api."TaskListRevision" where "key" = 'summary';
```

The repo also carries `services/tasks-api/test/triggerSearchPath.integration.test.ts`,
which builds the same trigger shape and drives it from a session whose `search_path` is
explicitly `"$user", public` (the production shape), with a negative control that must
raise `42P01` before the pin and succeed after it.

## Rollback

```sql
ALTER FUNCTION task_list_revision_bump() RESET search_path;
```

That restores the previous (unpinned) state — which re-opens the defect, so it is a
break-glass action only, and the write path should be restored with the mitigation
above in the same session. The migration itself is additive: it creates no table, no
trigger and no data, so the repo's migration model needs no down-migration.

## Prevention

- `scripts/check-trigger-search-path.mjs` runs in the `tasks-api tests (unit + db integration)` CI job, after `prisma migrate deploy`, and fails the build on an unpinned trigger function.
- `services/tasks-api/test/triggerSearchPath.integration.test.ts` fails on any `main` state where a trigger function is not pinned.
- Any new trigger function must be created with `SET search_path FROM CURRENT` in the same migration that creates it.
