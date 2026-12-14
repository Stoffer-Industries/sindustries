import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { authedRequest } from './helpers/auth';

/**
 * Real-DB integration test for the durable list revision
 * (task `f597a4a3` — "Reduce Tasks/Neon egress from full-thread polling",
 * design §1).
 *
 * The revision is what lets the list endpoint answer a conditional request
 * with `304` instead of re-running the list query, so its invalidation
 * behaviour is the correctness core of AC3. A mocked Prisma client cannot
 * prove the database triggers fire; this test writes through the real
 * database and reads the revision back.
 *
 * Scope of the triggers: task/tag tables and the compact card relation inputs
 * advance the revision. Approval, attention-owner, dependency and comment
 * writes can change workflowGates, attentionOwners or dependencyBlocked even
 * when the parent Task row is untouched.
 */

const { prisma } = await import('../src/lib/prisma.ts');

async function readRevision(): Promise<bigint> {
  const row = await prisma.taskListRevision.findUnique({ where: { key: 'summary' } });
  if (!row) throw new Error('TaskListRevision singleton row is missing — migration not applied');
  return row.revision;
}

const createdTaskIds: string[] = [];

afterAll(async () => {
  for (const id of createdTaskIds) {
    await prisma.task.deleteMany({ where: { id } });
  }
  await prisma.$disconnect();
});

describe('TaskListRevision triggers', () => {
  it('has the singleton row the read path expects', async () => {
    const row = await prisma.taskListRevision.findUnique({ where: { key: 'summary' } });
    expect(row).not.toBeNull();
    expect(row?.key).toBe('summary');
  });

  it('advances on a task insert', async () => {
    const before = await readRevision();
    const created = await prisma.task.create({
      data: { title: `revision-probe-${Date.now()}`, status: 'open', priority: 'medium' }
    });
    createdTaskIds.push(created.id);
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances on a summary-visible task update', async () => {
    const before = await readRevision();
    await prisma.task.update({
      where: { id: createdTaskIds[0] },
      data: { title: `revision-probe-updated-${Date.now()}` }
    });
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances on a tag change', async () => {
    const before = await readRevision();
    const tag = await prisma.tag.upsert({
      where: { name: 'revision-probe-tag' },
      update: {},
      create: { name: 'revision-probe-tag' }
    });
    await prisma.taskTag.createMany({
      data: [{ taskId: createdTaskIds[0], tagId: tag.id }]
    });
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances on a tag rename — the summary carries the tag name', async () => {
    const before = await readRevision();
    const original = `revision-probe-rename-${Date.now()}`;
    const tag = await prisma.tag.create({ data: { name: original } });
    await prisma.taskTag.create({
      data: { taskId: createdTaskIds[0], tagId: tag.id }
    });
    const afterLink = await readRevision();
    expect(afterLink).toBeGreaterThan(before);

    await prisma.tag.update({
      where: { id: tag.id },
      data: { name: `${original}-renamed` }
    });
    const afterRename = await readRevision();
    expect(afterRename).toBeGreaterThan(afterLink);

    await prisma.tag.delete({ where: { id: tag.id } });
  });

  it('advances for a comment because delivery-evidence markers can change workflow gates', async () => {
    const before = await readRevision();
    await prisma.taskComment.create({
      data: {
        taskId: createdTaskIds[0],
        author: 'Rowan',
        body: 'revision probe comment'
      }
    });
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances for workflow-gate approval changes', async () => {
    const before = await readRevision();
    await prisma.taskApproval.create({
      data: {
        taskId: createdTaskIds[0],
        type: 'spec',
        owner: 'Tom',
        state: 'approved'
      }
    });
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances for attention-owner relation changes', async () => {
    const before = await readRevision();
    await prisma.taskAttentionOwner.create({
      data: {
        taskId: createdTaskIds[0],
        owner: 'Quinn',
        position: 0
      }
    });
    const after = await readRevision();
    expect(after).toBeGreaterThan(before);
  });

  it('advances when a dependency is linked and when the dependency completes', async () => {
    const dependency = await prisma.task.create({
      data: { title: `revision-dependency-${Date.now()}`, status: 'doing', priority: 'medium' }
    });
    createdTaskIds.push(dependency.id);

    const beforeLink = await readRevision();
    await prisma.taskDependency.create({
      data: { taskId: createdTaskIds[0], dependsOnId: dependency.id }
    });
    const afterLink = await readRevision();
    expect(afterLink).toBeGreaterThan(beforeLink);

    const app = createApp();
    const beforeCompletion = await authedRequest(app)
      .get('/api/v1/tasks')
      .query({ q: 'revision-probe-', limit: 100 });
    expect(beforeCompletion.status).toBe(200);
    expect(beforeCompletion.body.data.find((task) => task.id === createdTaskIds[0]))
      .toMatchObject({ dependencyBlocked: true });
    const beforeCompletionEtag = beforeCompletion.headers.etag;

    await prisma.task.update({
      where: { id: dependency.id },
      data: { status: 'done', completedAt: new Date() }
    });
    const afterCompletion = await readRevision();
    expect(afterCompletion).toBeGreaterThan(afterLink);

    const afterCompletionResponse = await authedRequest(app)
      .get('/api/v1/tasks')
      .set('If-None-Match', beforeCompletionEtag)
      .query({ q: 'revision-probe-', limit: 100 });
    expect(afterCompletionResponse.status).toBe(200);
    expect(afterCompletionResponse.body.data.find((task) => task.id === createdTaskIds[0]))
      .toMatchObject({ dependencyBlocked: false });
  });

  it('advances once for a bulk update, not once per row', async () => {
    const before = await readRevision();
    await prisma.task.updateMany({
      where: { id: { in: createdTaskIds } },
      data: { priority: 'low' }
    });
    const after = await readRevision();
    expect(after).toBe(before + 1n);
  });
});
