import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Regression test for task `f6131c8e` — "pin the list-revision trigger
 * function's search_path" (incident
 * `tasks-api-production-write-500-trigger-search-path-2026-12-12`).
 *
 * The defect: migration `20261210110000_add_task_list_revision` created
 * `task_list_revision_bump()` with an UNQUALIFIED table reference and no
 * pinned `search_path`, so the trigger body resolved against the CALLING
 * session's `search_path`. The platform tables live in `tasks_api`; the
 * production session's `search_path` is `"$user", public` (the DSN's
 * `schema=tasks_api` configures Prisma, not the Postgres session), so every
 * task/tag/task-tag write raised 42P01 -> Prisma P2021 -> HTTP 500.
 *
 * The fixture mirrors the real shape: a statement-level trigger on the base
 * table ("Task") whose body bumps a DIFFERENT table ("TaskListRevision") by
 * an unqualified name — the same shape as the production trigger, so no
 * trigger recursion.
 *
 * Why this test cannot inherit the ambient CI session: CI runs with
 * `DATABASE_URL=...?schema=tasks_api`, which Prisma turns into a session
 * `search_path` that CONTAINS `tasks_api` — so the unqualified reference
 * resolves and the bug is invisible on `main`. This test therefore builds the
 * trigger shape in a fixture schema and drives it from a session whose
 * `search_path` is explicitly `"$user", public` — the production shape.
 *
 * It carries a negative control: the SAME write must raise 42P01 before the
 * function is pinned and must succeed afterwards. Without the negative
 * control the test could pass against a broken fix.
 */

const FIXTURE_SCHEMA = 'tasks_api_trigger_search_path_fixture';
const FIXTURE_FUNCTION = 'trigger_search_path_bump';
const BASE_TABLE = 'Task';
const REVISION_TABLE = 'TaskListRevision';
const MIGRATION_FILE = new URL(
  '../prisma/migrations/20261215010000_pin_task_list_revision_search_path/migration.sql',
  import.meta.url
);

// The production session shape. Quoted "$user" is still substituted by
// Postgres inside `search_path`.
const PRODUCTION_SEARCH_PATH = '"$user", public';

// A schema-qualified write, exactly like the ones Prisma emits.
const WRITE_STATEMENT = `UPDATE "${FIXTURE_SCHEMA}"."${BASE_TABLE}" SET "title" = "title" WHERE false`;

function connectionString(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  const url = new URL(raw);
  // node-postgres forwards unknown query parameters to the server as startup
  // options and `schema` is not one of them.
  url.searchParams.delete('schema');
  return url.toString();
}

async function openSession(searchPath?: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: connectionString() });
  await client.connect();
  if (searchPath) {
    await client.query(`SET search_path TO ${searchPath}`);
  }
  return client;
}

let admin: pg.Client;

beforeAll(async () => {
  admin = await openSession();
  // Start from a clean fixture: a leftover pinned function from an earlier run
  // would make the negative control pass for the wrong reason.
  await admin.query(`DROP SCHEMA IF EXISTS ${FIXTURE_SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${FIXTURE_SCHEMA}`);
  await admin.query(`SET search_path TO ${FIXTURE_SCHEMA}, public`);
  await admin.query(
    `CREATE TABLE IF NOT EXISTS "${BASE_TABLE}" ("id" text PRIMARY KEY, "title" text NOT NULL)`
  );
  await admin.query(
    `CREATE TABLE IF NOT EXISTS "${REVISION_TABLE}" ("key" text PRIMARY KEY, "revision" bigint NOT NULL DEFAULT 0)`
  );
  // The singleton revision row the production trigger maintains.
  await admin.query(
    `INSERT INTO "${REVISION_TABLE}" ("key", "revision") VALUES ('summary', 0)`
  );
  // The defect's shape: a statement-level trigger whose body references the
  // revision table by an UNQUALIFIED name.
  await admin.query(`
    CREATE OR REPLACE FUNCTION ${FIXTURE_FUNCTION}() RETURNS TRIGGER AS $$
    BEGIN
      UPDATE "${REVISION_TABLE}" SET "revision" = "revision" + 1 WHERE "key" = 'summary';
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);
  await admin.query(
    `DROP TRIGGER IF EXISTS ${BASE_TABLE}_bump_trigger ON "${BASE_TABLE}"`
  );
  await admin.query(`
    CREATE TRIGGER ${BASE_TABLE}_bump_trigger
      AFTER UPDATE ON "${BASE_TABLE}"
      FOR EACH STATEMENT
      EXECUTE FUNCTION ${FIXTURE_FUNCTION}()
  `);
});

afterAll(async () => {
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${FIXTURE_SCHEMA} CASCADE`);
    await admin.end();
  }
});

describe('trigger function search_path pinning (f6131c8e)', () => {
  it('raises 42P01 from a production-shaped session while the function is unpinned', async () => {
    const session = await openSession(PRODUCTION_SEARCH_PATH);
    try {
      await expect(session.query(WRITE_STATEMENT)).rejects.toMatchObject({ code: '42P01' });
    } finally {
      await session.end();
    }
  });

  it('leaves the trigger function unpinned in pg_proc until it is pinned', async () => {
    const result = await admin.query(
      `SELECT coalesce(array_to_string(proconfig, ','), '(none)') AS proconfig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proname = '${FIXTURE_FUNCTION}' AND n.nspname = '${FIXTURE_SCHEMA}'`
    );
    expect(result.rows[0]?.proconfig ?? '(none)').not.toContain('search_path=');
  });

  it('serves the same write after the function is pinned, from the same session shape', async () => {
    // Pin it the way the migration does: resolve the owning schema first, then
    // capture the session's path with `FROM CURRENT`.
    await admin.query('BEGIN');
    await admin.query(
      `SELECT set_config('search_path', format('%I, public', '${FIXTURE_SCHEMA}'), true)`
    );
    await admin.query(`ALTER FUNCTION ${FIXTURE_FUNCTION}() SET search_path FROM CURRENT`);
    await admin.query('COMMIT');

    const pinned = await admin.query(
      `SELECT array_to_string(proconfig, ',') AS proconfig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proname = '${FIXTURE_FUNCTION}' AND n.nspname = '${FIXTURE_SCHEMA}'`
    );
    expect(pinned.rows[0]?.proconfig ?? '').toContain('search_path=');

    const session = await openSession(PRODUCTION_SEARCH_PATH);
    try {
      await expect(session.query(WRITE_STATEMENT)).resolves.toBeDefined();
      const counter = await session.query(
        `SELECT "revision" FROM "${FIXTURE_SCHEMA}"."${REVISION_TABLE}" WHERE "key" = 'summary'`
      );
      expect(counter.rows[0]?.revision).toBe('1');
    } finally {
      await session.end();
    }
  });

  it('is idempotent - re-running the migration leaves the function pinned and does not error', async () => {
    const migration = readFileSync(MIGRATION_FILE, 'utf8');
    const realFunction = `select array_to_string(p.proconfig, ',') as proconfig
                             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                            where p.proname = 'task_list_revision_bump'
                              and n.nspname = current_schema()`;

    await admin.query('BEGIN');
    try {
      await admin.query(migration);
      const first = await admin.query(realFunction);
      await admin.query(migration);
      const second = await admin.query(realFunction);
      expect(first.rows[0]?.proconfig ?? '').toContain('search_path=');
      expect(second.rows[0]?.proconfig).toBe(first.rows[0]?.proconfig);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
