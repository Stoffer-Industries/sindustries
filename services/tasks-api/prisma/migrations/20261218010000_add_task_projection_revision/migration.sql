-- Durable per-task revision for the compact workflow projection
-- (task feb028e2, slice 4 — conditional reads on the compact route, AC3/AC4).
--
-- One row per task. `revision` is incremented by database triggers whenever a
-- write can change the projection's payload: the task row itself, its tags,
-- its comments, its approvals, its attention owners and its dependencies.
--
-- Why per task and not one global row: the compact route is read one task at
-- a time by the automation fleet. A global revision is invalidated by EVERY
-- write in the fleet, so a write to one task would invalidate every other
-- task's cached read — which makes a per-task conditional read (AC4)
-- unsatisfiable and drives the hit rate to the near-zero the spec warns
-- about.
--
-- Why a database trigger instead of a helper called from every route: the
-- revision has to advance for EVERY writer — the API, migration scripts,
-- repair scripts, and any future worker — in the same transaction as the
-- mutation. A trigger cannot be forgotten on a code path that does not know
-- it exists.
--
-- Why a durable row instead of an in-process counter: the tasks-api runs on
-- more than one Fly instance and restarts. An instance-local counter would
-- let a second instance answer a stale `304` after a write that landed on
-- the first one.
--
-- The migration is additive and reversible. Rollback drops the triggers and
-- the table; no task data is rewritten and the route keeps working without
-- it.
CREATE TABLE "TaskProjectionRevision" (
    "taskId" UUID NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskProjectionRevision_pkey" PRIMARY KEY ("taskId")
);

-- Bump helper for the TASK row itself (its key column is "id", not
-- "taskId", so this cannot share the child-row helper below).
--
-- DELETE drops the revision row: the task is gone, so a client holding the
-- old validator must get the 404 rather than a validator for a task that no
-- longer exists.
CREATE OR REPLACE FUNCTION task_projection_revision_bump_task() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM "TaskProjectionRevision" WHERE "taskId" = OLD."id";
        RETURN NULL;
    END IF;

    INSERT INTO "TaskProjectionRevision" ("taskId", "revision", "updatedAt")
    VALUES (NEW."id", 1, CURRENT_TIMESTAMP)
    ON CONFLICT ("taskId") DO UPDATE
       SET "revision" = "TaskProjectionRevision"."revision" + 1,
           "updatedAt" = CURRENT_TIMESTAMP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Bump helper for the child relations (comments, tags, approvals, attention
-- owners, dependencies). They all carry "taskId".
--
-- The child row can disappear as a side effect of deleting its task (the
-- cascade), and the cascade's removals must NOT resurrect a revision row for
-- a task that is gone — hence the existence check.
CREATE OR REPLACE FUNCTION task_projection_revision_bump_child() RETURNS TRIGGER AS $$
DECLARE
    target UUID;
BEGIN
    IF TG_OP = 'DELETE' THEN
        target := OLD."taskId";
    ELSE
        target := NEW."taskId";
    END IF;

    IF NOT EXISTS (SELECT 1 FROM "Task" WHERE "id" = target) THEN
        RETURN NULL;
    END IF;

    INSERT INTO "TaskProjectionRevision" ("taskId", "revision", "updatedAt")
    VALUES (target, 1, CURRENT_TIMESTAMP)
    ON CONFLICT ("taskId") DO UPDATE
       SET "revision" = "TaskProjectionRevision"."revision" + 1,
           "updatedAt" = CURRENT_TIMESTAMP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Pin both helpers' search_path.
--
-- Incident:  tasks-api-production-write-500-trigger-search-path-2026-12-12
-- Runbook:   infra/runbooks/tasks-api-production-write-500-trigger-search-path.md
--
-- The same trap the list revision fell into: an UNQUALIFIED table reference
-- inside a trigger body resolves against the CALLING session's search_path.
-- The table lives in the tasks_api schema and the production session path is
-- "$user", public (the DSN's `schema=tasks_api` configures Prisma, not the
-- Postgres session), so an unpinned body raises 42P01 and every task write
-- 500s. The pin below is resolved from the CATALOG (never hard-coded), so it
-- is correct in production, staging and prodlike alike.
--
-- Everything happens in ONE transaction (the migration file's implicit
-- transaction) and in ONE statement, so the resolved schema and the pinned
-- value cannot drift apart.
DO $$
DECLARE
    v_fn_schemas  text[];
    v_tbl_schemas text[];
    v_shared      text[];
    v_reg         regclass;
BEGIN
    -- Schemas that own the trigger functions.
    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_fn_schemas
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname IN ('task_projection_revision_bump_task', 'task_projection_revision_bump_child')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    -- Schemas that own the table the trigger bodies update.
    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_tbl_schemas
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'TaskProjectionRevision'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    -- The schema that owns BOTH.
    SELECT coalesce(array_agg(s ORDER BY s), '{}'::text[])
      INTO v_shared
      FROM (
            SELECT unnest(v_fn_schemas)  AS s
            INTERSECT
            SELECT unnest(v_tbl_schemas) AS s
           ) shared;

    -- Precondition: name the CAUSE, not the symptom.
    IF array_length(v_shared, 1) IS NULL THEN
        RAISE EXCEPTION 'precondition not met: the projection revision trigger functions and "TaskProjectionRevision" do not share a schema (functions=% table=%)',
            v_fn_schemas, v_tbl_schemas;
    END IF;

    IF array_length(v_shared, 1) > 1 THEN
        RAISE EXCEPTION 'precondition not met: the projection revision trigger functions and "TaskProjectionRevision" both exist in % schemas (%) - refusing to guess which schema to pin',
            array_length(v_shared, 1), v_shared;
    END IF;

    -- Pin both functions to the schema that owns the table.
    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_task() SET search_path = %I, public', v_shared[1], v_shared[1]);
    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_child() SET search_path = %I, public', v_shared[1], v_shared[1]);

    -- Post-condition: a migration that captured the wrong path would restore
    -- a broken write path in production while reporting success. Fail loudly
    -- instead.
    PERFORM set_config('search_path', format('%I, public', v_shared[1]), true);
    SELECT to_regclass('"TaskProjectionRevision"') INTO v_reg;
    IF v_reg IS NULL THEN
        RAISE EXCEPTION 'the pinned search_path does not resolve "TaskProjectionRevision" (search_path=%)',
            current_setting('search_path');
    END IF;
END $$;

-- The triggers. ROW-level, because the revision is per task: a statement
-- trigger cannot know which task changed.
CREATE TRIGGER task_projection_revision_task_trigger
AFTER INSERT OR UPDATE OR DELETE ON "Task"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_task();

CREATE TRIGGER task_projection_revision_task_tag_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskTag"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();

CREATE TRIGGER task_projection_revision_comment_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskComment"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();

CREATE TRIGGER task_projection_revision_approval_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskApproval"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();

CREATE TRIGGER task_projection_revision_attention_owner_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskAttentionOwner"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();

CREATE TRIGGER task_projection_revision_dependency_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskDependency"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();

-- Seed one row per task that already exists, so the read path never meets a
-- missing revision row for a task that is really there (a missing row is a
-- deploy defect, and the route treats it as one).
INSERT INTO "TaskProjectionRevision" ("taskId", "revision", "updatedAt")
SELECT "id", 0, CURRENT_TIMESTAMP FROM "Task"
ON CONFLICT ("taskId") DO NOTHING;
