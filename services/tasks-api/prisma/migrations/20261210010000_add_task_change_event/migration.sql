-- Durable task-change cursor for the SSE change stream (task a3eaf271).
--
-- One row per committed task mutation, written inside the same transaction as
-- the mutation. `seq` is the SSE event id and the `Last-Event-ID` resume
-- cursor; every API instance tails this table, which is what makes the
-- stream correct when more than one instance is running.
--
-- `taskId` is deliberately NOT a foreign key: the cursor is an append-only
-- log with a bounded retention window, and pruning it must not depend on the
-- task lifecycle.
CREATE TABLE "TaskChangeEvent" (
    "seq" BIGSERIAL NOT NULL,
    "taskId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "actor" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskChangeEvent_pkey" PRIMARY KEY ("seq")
);

CREATE INDEX "TaskChangeEvent_changedAt_idx" ON "TaskChangeEvent"("changedAt");
