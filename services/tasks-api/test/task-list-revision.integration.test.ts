import { afterAll, describe, expect, it } from 'vitest';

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
 * Scope of the triggers, per the approved design: `Task`, `TaskTag` and `Tag`
 * advance the revision (they are the summary-visible tables). Comments,
 * approvals, attention owners and dependencies do NOT — their complete
 * state stays on the detail endpoint and must not invalidate the board.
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

  it('does NOT advance for a comment — comments are not summary-visible', async () => {
    const before = await readRevision();
    await prisma.taskComment.create({
      data: {
        taskId: createdTaskIds[0],
        author: 'Rowan',
        body: 'revision probe comment'
      }
    });
    const after = await readRevision();
    expect(after).toBe(before);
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
