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

-- Resolve the schema that owns BOTH the trigger function and the table its
-- body updates, pin the function to that schema, and fail loudly when the
-- precondition is not met.
--
-- Everything happens in ONE transaction (the migration file's implicit
-- transaction) and in ONE statement, so the resolved schema and the pinned
-- value cannot drift apart:
--
--   * The schema is resolved from the CATALOG, never hard-coded, so this is
--     correct in production, staging and prodlike alike.
--   * The resolution is EXACT: the function and the table must share one
--     schema. `LIMIT 1` without an ORDER BY would pick arbitrarily if the
--     table ever existed in two schemas (review feedback on PR #1231), so an
--     ambiguous or unmet precondition raises instead of guessing.
--   * set_config(..., true) is transaction-local, so the captured search_path
--     cannot leak into a later migration on a reused connection.
DO $$
DECLARE
    v_fn_schemas  text[];
    v_tbl_schemas text[];
    v_shared      text[];
    v_cfg         text;
    v_reg         regclass;
BEGIN
    -- Schemas that own the trigger function.
    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_fn_schemas
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname = 'task_list_revision_bump'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    -- Schemas that own the table the trigger body updates.
    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_tbl_schemas
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'TaskListRevision'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    -- The schema that owns BOTH.
    SELECT coalesce(array_agg(s ORDER BY s), '{}'::text[])
      INTO v_shared
      FROM (
            SELECT unnest(v_fn_schemas)  AS s
            INTERSECT
            SELECT unnest(v_tbl_schemas) AS s
           ) shared;

    -- Precondition: name the CAUSE, not the symptom. Without this check the
    -- next statement would fail with "42883 function task_list_revision_bump()
    -- does not exist", which names a missing function rather than the missing
    -- base migration - and `prisma migrate deploy` runs on every production
    -- deploy (review feedback on PR #1231).
    IF array_length(v_shared, 1) IS NULL THEN
        IF array_length(v_fn_schemas, 1) IS NULL THEN
            RAISE EXCEPTION 'precondition not met: task_list_revision_bump() does not exist - migration 20261210110000_add_task_list_revision must be applied first';
        ELSIF array_length(v_tbl_schemas, 1) IS NULL THEN
            RAISE EXCEPTION 'precondition not met: "TaskListRevision" does not exist - migration 20261210110000_add_task_list_revision must be applied first';
        ELSE
            RAISE EXCEPTION 'precondition not met: task_list_revision_bump() lives in % but "TaskListRevision" lives in % - refusing to guess which schema to pin',
                v_fn_schemas, v_tbl_schemas;
        END IF;
    END IF;

    IF array_length(v_shared, 1) > 1 THEN
        RAISE EXCEPTION 'precondition not met: task_list_revision_bump() and "TaskListRevision" both exist in % schemas (%) - refusing to guess which schema to pin',
            array_length(v_shared, 1), v_shared;
    END IF;

    -- Make THIS transaction's search_path the resolved schema, so the
    -- `FROM CURRENT` capture below is meaningful in production, staging and
    -- prodlike alike.
    PERFORM set_config('search_path', format('%I, public', v_shared[1]), true);

    -- Pin the trigger function's search_path to the session's, captured now.
    -- `FROM CURRENT` (not a hard-coded schema) keeps this correct in every
    -- environment; the function is schema-qualified here so the pin cannot
    -- land on a same-named function in another schema.
    EXECUTE format('ALTER FUNCTION %I.task_list_revision_bump() SET search_path FROM CURRENT', v_shared[1]);

    -- Post-condition (Decision D3): a migration that captured the wrong path
    -- would restore a broken write path in production while reporting success.
    -- Fail loudly instead.
    SELECT array_to_string(p.proconfig, ',') INTO v_cfg
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname = 'task_list_revision_bump'
       AND n.nspname = v_shared[1];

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
