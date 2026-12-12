/**
 * Real-database coverage for the weekly-analytics query's raw SQL.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `GET /api/v1/feature-task-analytics/weekly` returned **HTTP 500 in
 * production** from 2026-12-12T04:12:25Z: Postgres
 * `42P01 relation "FeatureTaskAnalyticsEvent" does not exist`.
 *
 * The raw query named the relation UNQUALIFIED. An unqualified relation name is
 * resolved through the Postgres SESSION `search_path`, and the session path is
 * NOT the schema Prisma uses: the DSN's `?schema=tasks_api` tells PRISMA which
 * schema to qualify its own model queries with, it does not set the session
 * `search_path`. Production's session path is `"$user", public` (task
 * `f6131c8e`), so the relation could not be resolved.
 *
 * No existing test could see it:
 *  - the unit suite MOCKS the Prisma client, so the SQL is never executed;
 *  - local and CI sessions resolve the unqualified name, so the query only
 *    breaks where the session path excludes the schema.
 *
 * So this test pins the session `search_path` to production's shape and runs
 * the REAL query in it — and keeps a NEGATIVE CONTROL, so the test is known to
 * be able to fail: the same unqualified query, in the same pinned session,
 * must raise 42P01. Without the control the test cannot distinguish "fixed"
 * from "the ambient session happened to resolve the name" — the failure mode
 * that let `e8427ad2`'s defect survive a ten-hour production outage.
 *
 * Mirrors `workflow-projection.integration.test.ts` (task e8427ad2).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.ts';
import { fetchWeeklyAnalyticsCounts } from '../src/lib/featureTaskAnalyticsQuery.ts';
import { tasksSchemaName } from '../src/lib/schemaPreflight.ts';

const FIXTURE_TITLE = 'feature-task-analytics schema-qualification fixture';

const BUCKET_START = new Date('2026-01-05T00:00:00.000Z');
const BUCKET_END = new Date('2026-01-12T00:00:00.000Z');
const OCCURRED_AT = new Date('2026-01-06T12:00:00.000Z');

let taskId = '';

beforeAll(async () => {
  const task = await prisma.task.create({
    data: {
      title: FIXTURE_TITLE,
      status: 'open',
      priority: 'low'
    }
  });
  taskId = task.id;

  await prisma.featureTaskAnalyticsEvent.createMany({
    data: [
      {
        taskId,
        eventKey: `feature-task:${taskId}:terminal:done`,
        eventType: 'terminal_summary',
        occurredAt: OCCURRED_AT,
        terminalStatus: 'done',
        completionTimestamp: OCCURRED_AT,
        totalGateFailureCount: 2,
        capacityBlockCount: 1,
        qualityFailureCount: 1,
        prCycleTimeSeconds: 42,
        evidenceTypeDistribution: { unit: 1 }
      },
      {
        taskId,
        eventKey: `feature-task:${taskId}:ready_checks:capacity:0`,
        eventType: 'gate_failure',
        gate: 'ready_checks',
        cause: 'capacity',
        message: 'implementer capacity',
        occurredAt: OCCURRED_AT
      },
      {
        taskId,
        eventKey: `feature-task:${taskId}:verify_delivery:quality:0`,
        eventType: 'gate_failure',
        gate: 'verify_delivery',
        cause: 'quality',
        message: 'missing evidence',
        occurredAt: OCCURRED_AT
      }
    ]
  });
});

afterAll(async () => {
  if (!taskId) return;
  // The analytics rows cascade with the task.
  await prisma.task.deleteMany({ where: { id: taskId } });
});

describe('weekly analytics raw SQL in a production-shaped session', () => {
  it('resolves the analytics relation when the session search_path excludes the schema', async () => {
    const rows = await prisma.$transaction(async (tx) => {
      // Production's session path. The DSN's ?schema= does NOT set this.
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO "$user", public`);
      return fetchWeeklyAnalyticsCounts(tx as never, [{ start: BUCKET_START, end: BUCKET_END }]);
    });

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.bucketIndex).toBe(0);
    expect(row.terminalTaskCount).toBe(1);
    expect(row.gateFailureCount).toBe(2);
    expect(row.capacityFailureCount).toBe(1);
    expect(row.qualityFailureCount).toBe(1);
    expect(row.taskWithFailureCount).toBe(1);
  });

  it('uses the schema the datasource URL names, not a hard-coded one', () => {
    expect(tasksSchemaName()).toMatch(/^[A-Za-z_][A-Za-z0-9_$]*$/);
    const configured = new URL(process.env.DATABASE_URL ?? '').searchParams.get('schema');
    expect(tasksSchemaName()).toBe(configured && configured.length > 0 ? configured : 'public');
  });

  it('negative control: the UNQUALIFIED relation fails in the same pinned session', async () => {
    const failure = await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "$user", public`);
        await tx.$queryRawUnsafe(`SELECT 1 FROM "FeatureTaskAnalyticsEvent" LIMIT 1`);
      })
      .then(
        () => null,
        (thrown: unknown) => thrown
      );

    expect(failure).not.toBeNull();
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toContain('FeatureTaskAnalyticsEvent');
    // Postgres SQLSTATE for "relation does not exist".
    const meta = (failure as { meta?: { code?: string } })?.meta;
    if (meta?.code) expect(meta.code).toBe('42P01');
  });
});
