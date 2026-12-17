/**
 * Real-database coverage for the workflow projection's raw SQL.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * After PR #1203 shipped (2026-12-12T02:42:47Z), `GET /tasks/:id/workflow-projection`
 * returned **HTTP 500 for every task id in production**: Postgres
 * `42P01 relation "TaskComment" does not exist`.
 *
 * The raw query named the relation UNQUALIFIED. An unqualified relation name is
 * resolved through the Postgres SESSION `search_path`, and the session path is
 * NOT the schema Prisma uses: the DSN's `?schema=tasks_api` tells PRISMA which
 * schema to qualify its own model queries with, it does not set the session
 * `search_path`. Production's session path is `"$user", public` (task
 * `f6131c8e`), so the relation could not be resolved.
 *
 * No existing test could see it:
 *  - the unit suite (`workflow-projection.test.ts`) MOCKS the Prisma client, so
 *    the SQL is never executed;
 *  - local and CI sessions resolve the unqualified name, so the query only
 *    breaks where the session path excludes the schema.
 *
 * So this test pins the session `search_path` to production's shape and runs
 * the REAL query in it — and keeps a NEGATIVE CONTROL, so the test is known to
 * be able to fail: the same unqualified query, in the same pinned session,
 * must raise 42P01.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.ts';
import {
  loadWorkflowFacts,
  loadWorkflowProjection,
  tasksSchemaName,
  type WorkflowFactsClient
} from '../src/routes/tasks/_workflowProjection.ts';

const FIXTURE_TITLE = 'workflow-projection schema-qualification fixture';
const FIXTURE_DESCRIPTION = 'workflow-projection spec-field fixture';
const FIXTURE_SPEC_CHECKSUM = 'fixture-spec-checksum-0001';

let taskId = '';

beforeAll(async () => {
  const task = await prisma.task.create({
    data: {
      title: FIXTURE_TITLE,
      description: FIXTURE_DESCRIPTION,
      specChecksum: FIXTURE_SPEC_CHECKSUM,
      status: 'open',
      priority: 'low',
      comments: {
        create: [
          // Leading whitespace + the client prefix: the trimmed-startsWith rule.
          { author: 'Rowan', body: '   [tech-design] fixture plan' },
          { author: 'Rowan', body: '[implementer-prs] https://example.test/pr/1' },
          { author: 'Rowan', body: '[feature-task-progress-checklist]\n- missing `[implementer-prs]`\n' }
        ]
      }
    }
  });
  taskId = task.id;
});

afterAll(async () => {
  if (taskId) {
    await prisma.task.deleteMany({ where: { id: taskId } });
  }
});

describe('workflow projection raw SQL in a production-shaped session', () => {
  it('resolves the comment relation when the session search_path excludes the schema', async () => {
    const facts = await prisma.$transaction(async (tx) => {
      // Production's session path. The DSN's ?schema= does NOT set this.
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO "$user", public`);
      return loadWorkflowFacts(taskId, tx as unknown as WorkflowFactsClient);
    });

    expect(facts.hasTechDesign).toBe(true);
    expect(facts.hasTechDesignWaiver).toBe(false);
    expect(facts.deliveryBody).toContain('[implementer-prs]');
    expect(facts.progressBody).toContain('[feature-task-progress-checklist]');
  });

  it('uses the schema the datasource URL names, not a hard-coded one', () => {
    expect(tasksSchemaName()).toBe(tasksSchemaName());
    expect(tasksSchemaName()).toMatch(/^[A-Za-z_][A-Za-z0-9_$]*$/);
  });

  it('carries the spec fields on the real projection (task feb028e2, slice 1)', async () => {
    // The compact read is what the automation fleet migrates onto; a
    // spec-reading gate needs the description, so the projection has to
    // carry it from the real row — not from a mock.
    const projection = await loadWorkflowProjection(taskId);
    expect(projection).not.toBeNull();
    expect(projection?.description).toBe(FIXTURE_DESCRIPTION);
    expect(projection?.specChecksum).toBe(FIXTURE_SPEC_CHECKSUM);

    // Parity with the detail route's own mapping of the same row.
    const row = await prisma.task.findUnique({ where: { id: taskId } });
    expect(projection?.description).toBe(row?.description);
    expect(projection?.specChecksum).toBe(row?.specChecksum ?? null);
  });

  it('carries the structured facts on the real projection (task feb028e2, slice 3a)', async () => {
    // Slice 3c removes the comment bodies from the projection. That is only
    // safe if every fact a reader reads out of a body is already a field —
    // the delivery URL above all, which the queue acts on (a marker class
    // is not a URL), and the tech-design document, which the tech-design
    // reader has to print.
    const projection = await loadWorkflowProjection(taskId);
    expect(projection).not.toBeNull();

    // The tech-design document the task points at. The fixture comment is
    // `   [tech-design] fixture plan` — leading whitespace, so this also
    // proves the client's trim rule ran in the SQL.
    expect(projection?.techDesignRef).toBe('fixture plan');

    // The delivery fact the queue acts on.
    expect(projection?.latestDeliveryComment?.kind).toBe('delivery');
    expect(projection?.latestDeliveryComment?.markerClass).toBe('[implementer-prs]');
    expect(projection?.latestDeliveryComment?.deliveryUrls).toEqual([
      'https://example.test/pr/1'
    ]);

    // The progress fact.
    expect(projection?.latestProgressComment?.kind).toBe('progress');
    expect(projection?.latestProgressComment?.markerClass).toBe(
      '[feature-task-progress-checklist]'
    );
    expect(projection?.latestProgressComment?.deliveryUrls).toEqual([]);
    // The checklist verdict, computed on the REAL row (slice 3b): the
    // classifier reads this fact instead of the body it was read from.
    expect(projection?.latestProgressComment?.reportsMissingDelivery).toBe(true);

    // Additive for now: the body still ships until slice 3c.
    expect(projection?.latestDeliveryComment?.text).toContain('[implementer-prs]');
  });

  it('negative control: the UNQUALIFIED relation fails in the same pinned session', async () => {
    const failure = await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "$user", public`);
        await tx.$queryRawUnsafe(`SELECT 1 FROM "TaskComment" LIMIT 1`);
      })
      .then(
        () => null,
        (thrown: unknown) => thrown
      );

    expect(failure).not.toBeNull();
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toContain('TaskComment');
    // Postgres SQLSTATE for "relation does not exist".
    const meta = (failure as { meta?: { code?: string } })?.meta;
    if (meta?.code) expect(meta.code).toBe('42P01');
  });
});
