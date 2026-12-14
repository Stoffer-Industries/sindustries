#!/usr/bin/env node
// Audit every trigger function in the platform schemas for a pinned
// `search_path`.
//
// Incident: tasks-api-production-write-500-trigger-search-path-2026-12-12
// Runbook: infra/runbooks/tasks-api-production-write-500-trigger-search-path.md
//
// A trigger function whose body references a table by an UNQUALIFIED name and
// whose `proconfig` is empty resolves that name against the CALLING session's
// `search_path`. The production session's `search_path` is "$user", public,
// while the platform tables live in `tasks_api` / `budget_api` /
// `content_scheduler` - so the trigger raises 42P01 and every write to the
// table returns HTTP 500.
//
// This script is READ-ONLY. It prints every trigger function it finds and
// exits 1 when any of them is unpinned, so it can be used as a CI gate.
//
//   DATABASE_URL=postgresql://...?schema=tasks_api node scripts/check-trigger-search-path.mjs
//
// The `schema=` query parameter is stripped before connecting: node-postgres
// forwards unknown parameters to the server as startup options, and `schema`
// is not one of them.

import pg from 'pg';

const PLATFORM_SCHEMAS = ['tasks_api', 'budget_api', 'content_scheduler'];

const AUDIT_SQL = `
  SELECT n.nspname AS schema,
         p.proname AS function,
         coalesce(array_to_string(p.proconfig, ','), '(UNPINNED)') AS proconfig,
         (p.proconfig IS NULL
            OR NOT EXISTS (
                 SELECT 1 FROM unnest(p.proconfig) AS cfg
                  WHERE cfg LIKE 'search_path=%'
               )) AS unpinned
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prorettype = 'trigger'::regtype
     AND n.nspname = ANY ($1::text[])
   ORDER BY n.nspname, p.proname;
`;

function baseConnectionString() {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    console.error('DATABASE_URL is not set - cannot audit trigger functions.');
    process.exit(2);
  }
  const url = new URL(raw);
  url.searchParams.delete('schema');
  return url.toString();
}

async function main() {
  const client = new pg.Client({ connectionString: baseConnectionString() });
  await client.connect();

  let rows;
  try {
    rows = (await client.query(AUDIT_SQL, [PLATFORM_SCHEMAS])).rows;
  } finally {
    await client.end();
  }

  if (rows.length === 0) {
    console.log(
      `OK: no trigger functions in ${PLATFORM_SCHEMAS.join(', ')} - nothing to pin.`
    );
    return;
  }

  console.log(`Trigger functions in ${PLATFORM_SCHEMAS.join(', ')}:`);
  for (const row of rows) {
    console.log(
      `  ${row.unpinned ? 'UNPINNED' : 'pinned  '}  ${row.schema}.${row.function}  proconfig=${row.proconfig}`
    );
  }

  const unpinned = rows.filter((row) => row.unpinned);
  if (unpinned.length > 0) {
    console.error('');
    console.error(
      `FAIL: ${unpinned.length} trigger function(s) have no pinned search_path:`
    );
    for (const row of unpinned) {
      console.error(`  - ${row.schema}.${row.function}`);
    }
    console.error('');
    console.error(
      [
        "A trigger body that references a table by an unqualified name resolves it",
        "against the CALLING session's search_path. Pin it with:",
        '  ALTER FUNCTION <schema>.<function>() SET search_path FROM CURRENT;',
        'See infra/runbooks/tasks-api-production-write-500-trigger-search-path.md'
      ].join('\n')
    );
    process.exit(1);
  }

  console.log('OK: every trigger function has a pinned search_path.');
}

main().catch((error) => {
  console.error(`trigger search_path audit failed: ${error?.message ?? error}`);
  process.exit(2);
});
