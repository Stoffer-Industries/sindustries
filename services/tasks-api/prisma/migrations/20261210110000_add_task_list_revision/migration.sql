-- Durable list revision for the Tasks board read path (task f597a4a3,
-- "Reduce Tasks/Neon egress from full-thread polling").
--
-- One singleton row (`key = 'summary'`). `revision` is incremented by
-- database triggers whenever a summary-visible task field or a tag changes.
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
-- Scope: only `Task` and `TaskTag` are tracked, because those are the tables
-- whose contents appear in the bounded board summary. Comments, approvals,
-- attention owners and dependencies are NOT summary-visible; their complete
-- state stays on the detail endpoint and does not invalidate the board.
--
-- The migration is additive and reversible. Rollback drops the triggers and
-- the table; no task data is rewritten and the old route keeps working
-- without it.
CREATE TABLE "TaskListRevision" (
    "key" TEXT NOT NULL DEFAULT 'summary',
    "revision" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskListRevision_pkey" PRIMARY KEY ("key")
);

-- The singleton row the read path reads. `ON CONFLICT DO NOTHING` keeps the
-- migration idempotent if it is ever re-applied.
INSERT INTO "TaskListRevision" ("key", "revision", "updatedAt")
VALUES ('summary', 0, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- Bump helper. STATEMENT-level triggers call it once per statement, not once
-- per row, so a bulk update costs a single revision write.
CREATE OR REPLACE FUNCTION task_list_revision_bump() RETURNS TRIGGER AS $$
BEGIN
    UPDATE "TaskListRevision"
       SET "revision" = "revision" + 1,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE "key" = 'summary';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER task_list_revision_task_trigger
AFTER INSERT OR UPDATE OR DELETE ON "Task"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();

CREATE TRIGGER task_list_revision_task_tag_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskTag"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();
