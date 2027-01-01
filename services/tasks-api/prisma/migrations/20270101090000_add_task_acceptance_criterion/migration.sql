-- Task 221d02ad (M1a): structured acceptance criteria.
--
-- Acceptance criteria become a first-class child table instead of markdown
-- parsed out of the description (task 221d02ad, AC1). This migration is
-- additive only: it creates one enum, one table and one nullable column, and
-- mutates no existing row. Rollback is `DROP TABLE "TaskAcceptanceCriterion"`,
-- `DROP TYPE "AcStatus"` and `ALTER TABLE "Task" DROP COLUMN "acDigest"`.
--
-- The `Task.acDigest` column is populated by the backfill migration
-- (scripts/migrate-task-acceptance-criteria.ts, AC4) and stays NULL until
-- then; AC6's drift detection reads it once the backfill has run.

-- CreateEnum
CREATE TYPE "AcStatus" AS ENUM ('pending', 'met', 'maybe', 'deferred');

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "acDigest" TEXT;

-- CreateTable
CREATE TABLE "TaskAcceptanceCriterion" (
    "id" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "status" "AcStatus" NOT NULL DEFAULT 'pending',
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaskAcceptanceCriterion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TaskAcceptanceCriterion_taskId_idx" ON "TaskAcceptanceCriterion"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "TaskAcceptanceCriterion_taskId_label_key" ON "TaskAcceptanceCriterion"("taskId", "label");

-- AddForeignKey
ALTER TABLE "TaskAcceptanceCriterion" ADD CONSTRAINT "TaskAcceptanceCriterion_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
