-- Add Tom's qa_agent human-override path alongside Ash's mechanical
-- attestation (task `6e0bd691`, "Tom has no way to override the qa_agent
-- gate in the Tasks UI").
--
-- Background: task `ad8346ee` / incident `39667e62` made every `qa_agent`
-- grant require a fresh mechanical attestation (services/tasks-api/src/lib/
-- qaEvidenceAttestation.ts). That gate has no actor exception — Tom cannot
-- run the Rust `mechanical-evidence-check` subcommand himself, so he had no
-- way to intentionally approve qa_agent after reviewing a PR personally.
-- This migration adds the DATA needed for a distinct, auditable override
-- path; it does not touch the attestation gate itself, which stays exactly
-- as strict as before for the ordinary POST (services/tasks-api/src/routes/
-- taskApprovals.ts + qaEvidenceAttestation.ts are unchanged by this
-- migration).
--
-- New columns on "TaskApproval" (docs/specs/qa-agent-gate-human-override-
-- tasks-ui-tech-design.md):
--   qaGrantSource        'attested' | 'human_override' | NULL — which path
--                        granted a qa_agent approval. NULL for non-qa_agent
--                        approvals and for rows that have never been
--                        granted via either path.
--   overrideRequestId    the current pending override request id (NULL when
--                        there is no outstanding request). Compared by the
--                        private fulfilment route so a request that an
--                        attested grant has already raced and won cannot be
--                        fulfilled a second time (returns 409
--                        QA_OVERRIDE_REQUEST_STALE instead).
--   overrideRequestedBy  server-derived requester (always "Tom" today).
--   overrideRequestedAt  server timestamp of the request.
--   overrideReason       Tom's required, non-empty reason for the request.
--
-- Additive and backward-compatible: every new column is NULLable, so this
-- is a metadata-only change with no row rewrite and no lock contention on a
-- hot table. A `qa_agent` row written before this migration, or one that
-- has never been granted by either path, reads qaGrantSource = NULL — the
-- existing invalidation/UI logic must keep treating an unset grant source
-- exactly like an unset pin (fail-closed), never as an implicit "trusted".
--
-- Backfill: existing qa_agent rows that are already APPROVED and already
-- carry all three evidence pins (verifiedPrNumber/verifiedPrHeadSha/
-- verifiedAcSectionDigest, added by the `ad8346ee` migration
-- 20261022140000_add_qa_approval_evidence_pins) are retroactively known to
-- have gone through the mechanical attestation path — there was no other
-- way to write those three pins together before this migration — so they
-- backfill qaGrantSource = 'attested'. A pre-existing qa_agent row that is
-- missing any pin (a legacy/partial row) is NOT backfilled: it stays
-- qaGrantSource = NULL, which is deliberately indistinguishable from "never
-- granted" rather than guessed into either grant source. Fail-closed, same
-- posture as the pins themselves.

-- CreateEnum
CREATE TYPE "QaApprovalGrantSource" AS ENUM ('attested', 'human_override');

-- AlterTable
ALTER TABLE "TaskApproval"
  ADD COLUMN IF NOT EXISTS "qaGrantSource" "QaApprovalGrantSource",
  ADD COLUMN IF NOT EXISTS "overrideRequestId" UUID,
  ADD COLUMN IF NOT EXISTS "overrideRequestedBy" TEXT,
  ADD COLUMN IF NOT EXISTS "overrideRequestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "overrideReason" TEXT;

-- Backfill: only fully-pinned, already-approved qa_agent rows become
-- 'attested'. Everything else (including any row with a NULL pin) is left
-- NULL on purpose — see the fail-closed rationale above.
UPDATE "TaskApproval"
SET "qaGrantSource" = 'attested'
WHERE "type" = 'qa_agent'
  AND "state" = 'approved'
  AND "verifiedPrNumber" IS NOT NULL
  AND "verifiedPrHeadSha" IS NOT NULL
  AND "verifiedAcSectionDigest" IS NOT NULL;

-- Preflight (run before applying):
--   SELECT count(*) FILTER (
--            WHERE state = 'approved'
--              AND "verifiedPrNumber" IS NOT NULL
--              AND "verifiedPrHeadSha" IS NOT NULL
--              AND "verifiedAcSectionDigest" IS NOT NULL
--          ) AS will_backfill_attested,
--          count(*) FILTER (
--            WHERE state = 'approved'
--              AND ("verifiedPrNumber" IS NULL
--                   OR "verifiedPrHeadSha" IS NULL
--                   OR "verifiedAcSectionDigest" IS NULL)
--          ) AS approved_but_unpinned_stays_null
--     FROM "TaskApproval" WHERE type = 'qa_agent';
-- Expected: approved_but_unpinned_stays_null should be 0 in every
-- environment that has already deployed the ad8346ee gate (no code path
-- writes a qa_agent approval without all three pins since that migration);
-- any nonzero count here is a pre-existing legacy row and is intentionally
-- left NULL (fail-closed), not an error in this migration.

-- Post-apply (run after):
--   SELECT column_name, data_type, is_nullable
--     FROM information_schema.columns
--     WHERE table_name = 'TaskApproval'
--       AND column_name IN ('qaGrantSource','overrideRequestId',
--                            'overrideRequestedBy','overrideRequestedAt',
--                            'overrideReason');
-- Expected: five rows, all is_nullable = 'YES'; qaGrantSource data_type
-- 'USER-DEFINED' (enum), overrideRequestId 'uuid', overrideRequestedAt
-- 'timestamp without time zone', the other two 'text'.
--
--   SELECT "qaGrantSource", count(*) FROM "TaskApproval"
--     WHERE type = 'qa_agent' AND state = 'approved' GROUP BY 1;
-- Expected: matches the preflight will_backfill_attested count under
-- 'attested', and approved_but_unpinned_stays_null count under NULL.

-- Rollback (if the migration must be reversed):
--   ALTER TABLE "TaskApproval" DROP COLUMN IF EXISTS "qaGrantSource";
--   ALTER TABLE "TaskApproval" DROP COLUMN IF EXISTS "overrideRequestId";
--   ALTER TABLE "TaskApproval" DROP COLUMN IF EXISTS "overrideRequestedBy";
--   ALTER TABLE "TaskApproval" DROP COLUMN IF EXISTS "overrideRequestedAt";
--   ALTER TABLE "TaskApproval" DROP COLUMN IF EXISTS "overrideReason";
--   DROP TYPE IF EXISTS "QaApprovalGrantSource";
-- Note: this DESTROYS any recorded qa_agent human-override history (who
-- overrode, when, why) and any grant-source distinction for every row
-- written since this migration. Only revert if the enforcement/route code
-- that reads/writes these columns (qaAgentOverrides.ts, the taskApprovals.ts
-- attested-grant write path) is reverted in the same change.
