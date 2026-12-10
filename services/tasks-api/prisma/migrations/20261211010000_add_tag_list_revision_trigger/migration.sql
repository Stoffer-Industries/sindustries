-- Tag-rename invalidation for the durable list revision (task f597a4a3,
-- review feedback on PR #1179).
--
-- The board summary carries the tag NAME, not only the tag id: the summary
-- projection selects `tags: { include: { tag: true } }` and maps
-- `taskTag.tag?.name` into the payload. A rename of a `Tag` row therefore
-- changes the list payload of every task carrying that tag.
--
-- The triggers installed by the previous migration cover `Task` and
-- `TaskTag` only. `UPDATE "Tag" SET "name" = ...` touches neither table, so
-- no trigger fired, the revision did not advance, and the server kept
-- answering `304` with the old tag name until some unrelated task write
-- bumped the revision. That breaks the invariant this design publishes:
-- a `304` never hides a change to a field the summary actually carries.
--
-- Why INSERT and DELETE are included even though UPDATE is the gap: a tag
-- delete cascades into the `TaskTag` delete that is already covered, and a
-- tag insert changes no summary-visible row. Both are harmless extra
-- revision writes. Over-invalidation is the safe direction — narrowing the
-- trigger to `UPDATE` alone would add a second place to forget.
--
-- This is a separate migration rather than an edit to the earlier one, so
-- an environment that already applied the earlier migration does not hit a
-- checksum mismatch.
CREATE TRIGGER task_list_revision_tag_trigger
AFTER INSERT OR UPDATE OR DELETE ON "Tag"
FOR EACH STATEMENT EXECUTE FUNCTION task_list_revision_bump();
