-- Invalidation gaps in the durable per-task projection revision
-- (task feb028e2, slice 4 — PR #1248 deep review, critical points 1 and 2).
--
-- The previous migration installed revision triggers on "Task", "TaskTag",
-- "TaskComment", "TaskApproval", "TaskAttentionOwner" and "TaskDependency".
-- Two writes that CAN change a task's compact projection payload were not
-- covered by any of them, so the server could answer `304` with a body it
-- should have replaced:
--
--   1. Renaming a "Tag" row. The projection carries the tag NAME, not the
--      tag id: `_mapper.ts` maps `task.tags?.map((taskTag) => taskTag.tag?.name)`
--      into the payload. `UPDATE "Tag" SET "name" = ...` touches neither
--      "Task" nor "TaskTag", so no trigger fired, the task's revision did not
--      advance, and the route kept answering `304` with the old tag name
--      until some unrelated write to that task bumped the revision.
--      This is the same bug class the board's list revision already hit and
--      already fixed: 20261211010000_add_tag_list_revision_trigger exists
--      precisely because "a rename of a `Tag` row changes the list payload of
--      every task carrying that tag".
--
--   2. A write to a task's DEPENDENCY. The projection embeds the dependency's
--      live state (`dependsOn: { id, title, status, completedAt }`) and
--      derives `dependencyBlocked` from the dependency's status. A write to
--      the dependency D changes the payload of every task T that depends on D
--      — D's title, D's status, and T's `dependencyBlocked` — while only D's
--      own revision advanced. T's cached read kept its old validator, so the
--      server answered `304` and the client kept a stale dependency state,
--      including a stale `dependencyBlocked` gate signal.
--
-- Why the dependency fan-out stops at ONE level: a change to D's row changes
-- the fields T embeds, but it does not change T's OWN row. A task E that
-- depends on T embeds T's title and status, and those did not change — so E's
-- representation is unchanged and E's revision must NOT advance. Widening the
-- fan-out would over-invalidate and weaken AC4 for no correctness gain.
--
-- Why this is a separate migration rather than an edit to the earlier one:
-- an environment that already applied the earlier migration must not hit a
-- checksum mismatch. Same rule as 20261211010000.
--
-- Both helpers are set-based rather than row-by-row: one statement, one
-- revision write per affected task, no unbounded loop.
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

    -- Every task that depends on this one embeds this task's live state, so
    -- their representation changed too and their revision must advance.
    INSERT INTO "TaskProjectionRevision" ("taskId", "revision", "updatedAt")
    SELECT DISTINCT td."taskId", 1, CURRENT_TIMESTAMP
    FROM "TaskDependency" td
    WHERE td."dependsOnId" = NEW."id"
      AND EXISTS (SELECT 1 FROM "Task" t WHERE t."id" = td."taskId")
    ON CONFLICT ("taskId") DO UPDATE
       SET "revision" = "TaskProjectionRevision"."revision" + 1,
           "updatedAt" = CURRENT_TIMESTAMP;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Bump helper for a "Tag" row. The tasks carrying the tag are found through
-- "TaskTag" — the same join the list revision's tag trigger uses.
--
-- INSERT and DELETE are included even though UPDATE is the gap, because
-- over-invalidation is the safe direction and narrowing the trigger to
-- UPDATE alone would add a second place to forget. For DELETE the cascade
-- into "TaskTag" already bumps every carrier through the "TaskTag" trigger;
-- this statement is belt and braces for the case where the rows are still
-- visible to the trigger.
CREATE OR REPLACE FUNCTION task_projection_revision_bump_tag_tasks() RETURNS TRIGGER AS $$
DECLARE
    tag_id UUID;
BEGIN
    IF TG_OP = 'DELETE' THEN
        tag_id := OLD."id";
    ELSE
        tag_id := NEW."id";
    END IF;

    INSERT INTO "TaskProjectionRevision" ("taskId", "revision", "updatedAt")
    SELECT DISTINCT tt."taskId", 1, CURRENT_TIMESTAMP
    FROM "TaskTag" tt
    WHERE tt."tagId" = tag_id
      AND EXISTS (SELECT 1 FROM "Task" t WHERE t."id" = tt."taskId")
    ON CONFLICT ("taskId") DO UPDATE
       SET "revision" = "TaskProjectionRevision"."revision" + 1,
           "updatedAt" = CURRENT_TIMESTAMP;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Pin the search_path of every helper this schema owns.
--
-- Incident:  tasks-api-production-write-500-trigger-search-path-2026-12-12
-- Runbook:   infra/runbooks/tasks-api-production-write-500-trigger-search-path.md
--
-- The same trap the list revision fell into: an UNQUALIFIED table reference
-- inside a trigger body resolves against the CALLING session's search_path.
-- The table lives in the tasks_api schema and the production session path is
-- "$user", public, so an unpinned body raises 42P01 and every task write
-- 500s. The pin below is resolved from the CATALOG (never hard-coded), so it
-- is correct in production, staging and prodlike alike.
--
-- CREATE OR REPLACE may drop a function's stored configuration, so the pin
-- is re-applied here rather than assumed to have survived.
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
     WHERE p.proname IN (
               'task_projection_revision_bump_task',
               'task_projection_revision_bump_child',
               'task_projection_revision_bump_tag_tasks')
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

    -- Pin every helper to the schema that owns the table.
    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_task() SET search_path = %I, public', v_shared[1], v_shared[1]);
    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_child() SET search_path = %I, public', v_shared[1], v_shared[1]);
    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_tag_tasks() SET search_path = %I, public', v_shared[1], v_shared[1]);

    -- Post-condition: a migration that captured the wrong path would restore a
    -- broken write path in production while reporting success. Fail loudly
    -- instead.
    PERFORM set_config('search_path', format('%I, public', v_shared[1]), true);
    SELECT to_regclass('"TaskProjectionRevision"') INTO v_reg;
    IF v_reg IS NULL THEN
        RAISE EXCEPTION 'the pinned search_path does not resolve "TaskProjectionRevision" (search_path=%)',
            current_setting('search_path');
    END IF;
END $$;

-- The "Tag" trigger. ROW-level, because the revision is per task: a
-- statement trigger cannot know which tasks carried the renamed tag.
CREATE TRIGGER task_projection_revision_tag_trigger
AFTER INSERT OR UPDATE OR DELETE ON "Tag"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_tag_tasks();

-- One starting value (PR #1248 deep review, point 5). The trigger helpers
-- insert 1 and the backfill in the previous migration seeded 0, so a task
-- that existed before the migration started from a different value than a
-- task created after it. Harmless in practice — the contract version is in
-- the validator too — but one value is cheaper to reason about. The rows
-- are normalised to 1, which is what the helpers insert.
--
-- Every outstanding validator that referenced a 0 revision stops matching
-- once, so the clients re-read that task once. That is the safe direction.
UPDATE "TaskProjectionRevision" SET "revision" = 1 WHERE "revision" = 0;
