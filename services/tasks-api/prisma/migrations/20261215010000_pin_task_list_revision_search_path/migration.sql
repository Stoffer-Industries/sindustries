-- Pin task_list_revision_bump()'s search_path.
--
-- Incident:  tasks-api-production-write-500-trigger-search-path-2026-12-12
-- Runbook:   infra/runbooks/tasks-api-production-write-500-trigger-search-path.md
-- Repairs:   20261210110000_add_task_list_revision (and the Tag trigger added by
--             20261211010000_add_tag_list_revision_trigger).
--
-- The already-applied migration 20261210110000_add_task_list_revision must NOT
-- be edited - its checksum is recorded in every environment and a changed
-- checksum fails `prisma migrate deploy`. This migration is the additive fix.
--
-- Why: 20261210110000 created task_list_revision_bump() with an UNQUALIFIED
-- table reference and WITHOUT a pinned search_path, so the trigger body's
-- SQL resolved against the CALLING session's search_path. The table lives in
-- the tasks_api schema; the production session's search_path is "$user",
-- public (the DSN's `schema=tasks_api` configures Prisma, not the Postgres
-- session), so every task/tag/task-tag write raised 42P01 ("relation
-- "TaskListRevision" does not exist") -> Prisma P2021 -> HTTP 500 at
-- src/routes/tasks.ts:952. The durable list revision froze at 0.
--
-- Rollback: ALTER FUNCTION task_list_revision_bump() RESET search_path;

-- Resolve the schema that owns "TaskListRevision" from the catalog (never
-- hard-coded) and make it THIS transaction's search_path, so the
-- `FROM CURRENT` capture below is meaningful in production, staging and
-- prodlike alike. set_config(..., true) is transaction-local, so it cannot
-- leak into a later migration on a reused connection.
SELECT set_config(
  'search_path',
  (SELECT format('%I, public', n.nspname)
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'TaskListRevision'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    LIMIT 1),
  true);

-- Pin the trigger function's search_path to the session's, captured now.
-- `FROM CURRENT` (not a hard-coded schema) keeps this correct in every
-- environment.
ALTER FUNCTION task_list_revision_bump() SET search_path FROM CURRENT;

-- Post-condition (Decision D3): a migration that captured the wrong path would
-- restore a broken write path in production while reporting success. Fail
-- loudly instead.
DO $$
DECLARE
    v_cfg text;
    v_reg regclass;
BEGIN
    SELECT array_to_string(p.proconfig, ',') INTO v_cfg
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname = 'task_list_revision_bump'
       AND n.nspname = current_schema();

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
