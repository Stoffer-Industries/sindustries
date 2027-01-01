-- Task 221d02ad (M1b): the durable per-task projection revision must advance
-- when a task's STRUCTURED acceptance criteria change.
--
-- WHY THIS TRIGGER EXISTS
--
-- `GET /tasks/:id` answers `304 Not Modified` from the task's durable
-- revision row (`TaskProjectionRevision`), and the detail payload now
-- carries the structured acceptance criteria (task `221d02ad` M1b). The
-- revision triggers installed by 20261218010000 cover the task row itself,
-- its tags, comments, approvals, attention owners and dependencies — but NOT
-- the new `TaskAcceptanceCriterion` child table.
--
-- Without this trigger a criterion's status could change and the server
-- would keep answering `304` with the OLD criteria, so a client that reads
-- the task once and then revalidates would never see the new status. That is
-- the same invalidation gap the 20261218020000 migration closed for tags and
-- dependencies, in the same class.
--
-- The child table carries `taskId`, so it uses the EXISTING generic child
-- helper `task_projection_revision_bump_child()` rather than a new one.
--
-- WHY A SEPARATE MIGRATION RATHER THAN AN EDIT TO 20270101090000
--
-- An environment that already applied 20270101090000 must not hit a
-- checksum mismatch. Same rule as every other migration in this schema.
--
-- The helper's `search_path` pin is re-applied below: `CREATE OR REPLACE`
-- may drop a function's stored configuration, and the pin is resolved FROM
-- THE CATALOG (never hard-coded) so it is correct in production, staging and
-- prodlike alike.
DO $$
DECLARE
    v_fn_schemas  text[];
    v_tbl_schemas text[];
    v_shared      text[];
BEGIN
    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_fn_schemas
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname = 'task_projection_revision_bump_child'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
      INTO v_tbl_schemas
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'TaskProjectionRevision'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema');

    SELECT coalesce(array_agg(s ORDER BY s), '{}'::text[])
      INTO v_shared
      FROM (
            SELECT unnest(v_fn_schemas)  AS s
            INTERSECT
            SELECT unnest(v_tbl_schemas) AS s
           ) shared;

    IF array_length(v_shared, 1) IS NULL THEN
        RAISE EXCEPTION 'precondition not met: the projection revision child helper and "TaskProjectionRevision" do not share a schema (functions=% table=%)',
            v_fn_schemas, v_tbl_schemas;
    END IF;

    EXECUTE format('ALTER FUNCTION %I.task_projection_revision_bump_child() SET search_path = %I, public', v_shared[1], v_shared[1]);
END $$;

-- ROW-level, because the revision is per task.
CREATE TRIGGER task_projection_revision_acceptance_criterion_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskAcceptanceCriterion"
FOR EACH ROW EXECUTE FUNCTION task_projection_revision_bump_child();
