# tasks-api — an unqualified raw relation in production (`search_path` vs Prisma's schema)

**Incident key:** `tasks-api-feature-task-analytics-500-unqualified-relation-2026-12-12`
**Task:** `bd3fafe0` (`tasks-api: qualify the weekly-analytics raw relation`)
**First seen:** `2026-12-12T04:12:25Z` (deploy `3cadab5bd4757dfb2edae40798b552f7f9608a80`)

---

## The failure signature

```
PrismaClientKnownRequestError: Invalid `prisma.$queryRaw()` invocation:
  Raw query failed. Code: `42P01`.
  Message: `relation "FeatureTaskAnalyticsEvent" does not exist`
  at async fetchWeeklyAnalyticsCounts (/app/services/tasks-api/src/lib/featureTaskAnalyticsQuery.ts:12:16)
  code: 'P2010',  clientVersion: '5.22.0', meta: { code: '42P01' }
```

Two signals travel together and identify this class precisely:

- **Postgres SQLSTATE `42P01`** — "relation does not exist".
- **Prisma `P2010`** — the raw query itself failed (not a missing Prisma model,
  not a missing column).

`/health` stays **200** on every surface. The failure is route-scoped, so a
health check proves nothing about it.

## Why the table is present but the relation cannot be resolved

The table is **not** missing. Two independent facts confirm it:

- the daily migration-drift check reports `tasks-api | neon | tasks_api | clean`;
- the migration that creates the table is applied in production.

The real defect is that the raw query named the relation **unqualified**:

```sql
LEFT JOIN "FeatureTaskAnalyticsEvent" e
```

An unqualified relation name is resolved through the Postgres **session**
`search_path`. Production's session path is `"$user", public`.

The DSN's `?schema=tasks_api` tells **Prisma** which schema to qualify *its
own model queries* with. It does **not** set the Postgres session
`search_path`. Those are two different mechanisms, and only the first one
follows the DSN — which is why the table exists, Prisma can read it through the
model API, and the raw query still cannot resolve the name.

## Why no test caught it

- The **unit suite mocks the Prisma client**, so the SQL is never executed.
- **Local and CI sessions resolve the unqualified name**, because their
  session path includes the schema the table lives in.

Only a test that pins the session `search_path` to production's shape can see
this. That is the negative-control shape below, and it is why every fix in
this class ships with one.

## How to find the next offender

The audit is now a repeatable, read-only check:

```bash
node scripts/check-no-unqualified-raw-relation.mjs
```

It exits `1` and prints `file:line` for every unqualified quoted relation
under `services/tasks-api/src`, `services/budget-api/src` and
`services/content-scheduler-api/src`, and it runs in CI on every PR. The
equivalent one-off grep is:

```bash
git grep -nE '(FROM|JOIN) "[A-Z][A-Za-z]+"' -- \
  'services/tasks-api/src/**' 'services/budget-api/src/**' 'services/content-scheduler-api/src/**'
```

Both must return **zero** rows.

## The fix shape

Qualify the relation with the **same authority Prisma uses** — the `?schema=`
parameter of `DATABASE_URL`, falling back to `public` — never a hard-coded
schema name:

```ts
import { qualifiedRelation } from './schemaPreflight.ts';

const rows = await prismaClient.$queryRaw(Prisma.sql`
  ...
  LEFT JOIN ${qualifiedRelation('FeatureTaskAnalyticsEvent')} e
  ...
`);
```

`schemaPreflight.ts` owns that resolver for every raw query in the service
(`tasksSchemaName()` / `qualifiedRelation()`), so there is one source of truth
for "what schema does Prisma use" and one copy of the identifier guard.

## The negative-control shape (the part that makes the test real)

A test that only asserts the fixed query works cannot distinguish "fixed" from
"the ambient session happened to resolve the name". Pin the session and keep
the control:

```ts
await tx.$executeRawUnsafe(`SET LOCAL search_path TO "$user", public`);
// positive: the real query resolves the qualified relation
// control:  the unqualified form must still raise 42P01
await tx.$queryRawUnsafe(`SELECT 1 FROM "TaskComment" LIMIT 1`);
```

Without the control, the regression test can pass against a broken build.

## How to verify the fix in production

**A 200 on `/health` is not verification.** The route is auth-gated, so an
unauthenticated probe returns `401` and an authenticated call returns `500`
while broken.

Verify with an **authenticated** call to the affected route and check that the
response has a **body** — not merely a 200 status:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $TASKS_API_TOKEN" \
  "$TASKS_API_BASE/api/v1/feature-task-analytics/weekly?weeks=8"
```

`200` **with a JSON body containing the weekly buckets** is the pass
condition. Post the deployed SHA on the task so the verification is tied to a
specific build.

## Related incidents

- `e8427ad2` — the projection's `"TaskComment"` relation, same class, shipped
  and survived ten hours before it was found.
- `f6131c8e` — the list-revision trigger function's `search_path`, same
  underlying confusion between the session path and Prisma's schema.

Both predate this runbook. The pattern they share — *a session-level setting
silently assumed to be a library-level setting* — is the reason the resolver
is now shared and the class is now detected by a lint.
