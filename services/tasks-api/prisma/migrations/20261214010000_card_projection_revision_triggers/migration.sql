-- Relation-aware invalidation for the compact task-card projection.
--
-- The list now carries ordered attention-owner names, the current derived
-- workflow gate and dependencyBlocked. Those values can change without a
-- write to Task/TaskTag/Tag, so the durable list revision must cover every
-- relation that feeds them. Statement-level triggers preserve the existing
-- one-bump-per-write behaviour. TaskComment intentionally over-invalidates:
-- only delivery-evidence marker comments affect the gate, but invalidating all
-- comment writes is safer than duplicating marker parsing in SQL.
CREATE TRIGGER task_list_revision_approval_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskApproval"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();

CREATE TRIGGER task_list_revision_attention_owner_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskAttentionOwner"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();

CREATE TRIGGER task_list_revision_dependency_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskDependency"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();

CREATE TRIGGER task_list_revision_comment_trigger
AFTER INSERT OR UPDATE OR DELETE ON "TaskComment"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();

-- Invalidate validators issued before this projection existed even when no
-- domain row changes during the deploy window. The v2 contract marker handles
-- browser validators across code versions; this durable bump also makes the
-- migration's representation change explicit to every API instance.
UPDATE "TaskListRevision"
SET "revision" = "revision" + 1
WHERE "key" = 'summary';
