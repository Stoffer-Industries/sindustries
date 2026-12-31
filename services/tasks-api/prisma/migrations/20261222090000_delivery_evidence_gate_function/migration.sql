-- Task 61a4a22b: keep delivery-evidence comment bodies inside Postgres.
DO $$
DECLARE
  v_schemas text[];
BEGIN
  SELECT coalesce(array_agg(n.nspname ORDER BY n.nspname), '{}'::text[])
    INTO v_schemas
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relname = 'TaskComment'
     AND c.relkind IN ('r', 'p')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema');
  IF array_length(v_schemas, 1) IS NULL THEN
    RAISE EXCEPTION 'precondition not met: "TaskComment" does not exist';
  END IF;
  IF array_length(v_schemas, 1) <> 1 THEN
    RAISE EXCEPTION 'precondition not met: "TaskComment" exists in multiple schemas (%)', v_schemas;
  END IF;
  PERFORM set_config('search_path', format('%I, public', v_schemas[1]), true);
END $$;

CREATE OR REPLACE FUNCTION delivery_evidence_blocks_qa(p_task_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path FROM CURRENT
AS $$
DECLARE
  v_state record;
  v_comment record;
  v_json_text text;
  v_state_json jsonb;
  v_fingerprint text;
  v_body text;
  -- JavaScript String.trimStart() whitespace, used by the retired Node rule.
  v_trim_chars text := chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)
    ||chr(160)||chr(5760)||chr(8192)||chr(8193)||chr(8194)||chr(8195)
    ||chr(8196)||chr(8197)||chr(8198)||chr(8199)||chr(8200)||chr(8201)
    ||chr(8202)||chr(8232)||chr(8233)||chr(8239)||chr(8287)||chr(12288)||chr(65279);
BEGIN
  IF p_task_id IS NULL THEN RETURN false; END IF;

  SELECT c."id", c."createdAt", c."body"
    INTO v_state
    FROM "TaskComment" c
   WHERE c."taskId" = p_task_id
     AND starts_with(c."body", '[lobster-state]')
   ORDER BY c."createdAt" DESC, c."id" DESC
   LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;

  v_json_text := substring(v_state."body" FROM '```json[[:space:]]*([[:print:][:space:]]*?)[[:space:]]*```');
  IF v_json_text IS NULL THEN RETURN false; END IF;
  BEGIN
    v_state_json := v_json_text::jsonb;
  EXCEPTION WHEN others THEN
    RETURN false;
  END;
  v_fingerprint := v_state_json ->> 'failureFingerprint';
  IF v_fingerprint IS NULL OR btrim(v_fingerprint) = '' THEN RETURN false; END IF;

  -- A delivery marker after the failed state requires another Lobster pass.
  IF EXISTS (
    SELECT 1 FROM "TaskComment" c
     WHERE c."taskId" = p_task_id
       AND (c."createdAt", c."id") > (v_state."createdAt", v_state."id")
       AND EXISTS (
         SELECT 1 FROM regexp_split_to_table(c."body", E'\n') AS line
          WHERE starts_with(ltrim(line, v_trim_chars), '[implementer-prs]')
             OR starts_with(ltrim(line, v_trim_chars), '[rowan-prs]')
       )
  ) THEN RETURN true; END IF;

  -- Most-recent decisive evidence wins. Suppression wins within one comment,
  -- matching the previous TypeScript check order.
  FOR v_comment IN
    SELECT c."body"
      FROM "TaskComment" c
     WHERE c."taskId" = p_task_id
       AND (c."createdAt", c."id") <= (v_state."createdAt", v_state."id")
       AND EXISTS (
         SELECT 1 FROM regexp_split_to_table(c."body", E'\n') AS line
          WHERE starts_with(ltrim(line, v_trim_chars), '[qa-agent-blocked]')
             OR starts_with(ltrim(line, v_trim_chars), '[qa-agent-deferred]')
             OR starts_with(ltrim(line, v_trim_chars), '[feature-task-progress-checklist]')
             OR starts_with(ltrim(line, v_trim_chars), '[code-task-progress-checklist]')
             OR starts_with(ltrim(line, v_trim_chars), '[feature-task-blocked]')
             OR starts_with(ltrim(line, v_trim_chars), '[code-task-blocked]')
       )
     ORDER BY c."createdAt" DESC, c."id" DESC
  LOOP
    v_body := v_comment."body";
    IF EXISTS (
      SELECT 1 FROM regexp_split_to_table(v_body, E'\n') AS line
       WHERE starts_with(ltrim(line, v_trim_chars), '[qa-agent-blocked]')
          OR starts_with(ltrim(line, v_trim_chars), '[qa-agent-deferred]')
    ) THEN RETURN false; END IF;
    IF EXISTS (
      SELECT 1 FROM regexp_split_to_table(v_body, E'\n') AS line
       WHERE starts_with(ltrim(line, v_trim_chars), '[feature-task-progress-checklist]')
          OR starts_with(ltrim(line, v_trim_chars), '[code-task-progress-checklist]')
          OR starts_with(ltrim(line, v_trim_chars), '[feature-task-blocked]')
          OR starts_with(ltrim(line, v_trim_chars), '[code-task-blocked]')
    ) THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END;
$$;

COMMENT ON FUNCTION delivery_evidence_blocks_qa(uuid) IS
  'Task 61a4a22b: sole marker vocabulary and state machine for the qa_agent delivery-evidence gate; returns only the derived boolean.';
