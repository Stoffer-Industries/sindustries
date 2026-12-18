import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { authedRequest } from './helpers/auth';

/**
 * Real-DB integration test for the durable PER-TASK projection revision
 * (task `feb028e2`, slice 4 — conditional reads on the compact route,
 * AC3/AC4).
 *
 * The revision is what lets the compact route answer a conditional request
 * with `304` instead of re-running the projection query, so its invalidation
 * behaviour is the correctness core of AC3 and AC4. A mocked Prisma client
 * cannot prove the database triggers fire; this test writes through the real
 * database and reads the revision back.
 *
 * The property that separates this from the board's global list revision:
 * **a write to one task must not advance another task's revision.** Against
 * a global revision every write in the fleet invalidates every reader, and
 * AC4 is unsatisfiable.
 */

const { prisma } = await import('../src/lib/prisma.ts');

async function readRevision(taskId: string): Promise<bigint> {
  const row = await prisma.taskProjectionRevision.findUnique({ where: { taskId } });
  if (!row) throw new Error('TaskProjectionRevision row is missing — migration not applied');
  return row.revision;
}

async function createTask(label: string): Promise<string> {
  const created = await prisma.task.create({
    data: { title: `projection-revision-${label}-${Date.now()}`, status: 'open', priority: 'medium' }
  });
  createdTaskIds.push(created.id);
  return created.id;
}

const createdTaskIds: string[] = [];

afterAll(async () => {
  for (const id of createdTaskIds) {
    await prisma.task.deleteMany({ where: { id } });
  }
  await prisma.$disconnect();
});

describe('TaskProjectionRevision triggers', () => {
  it('creates a revision row when a task is created', async () => {
    const id = await createTask('create');
    expect(await readRevision(id)).toBeGreaterThan(0n);
  });

  it('advances only for the task that changed (AC4)', async () => {
    const taskA = await createTask('a');
    const taskB = await createTask('b');

    const aBefore = await readRevision(taskA);
    const bBefore = await readRevision(taskB);

    await prisma.taskComment.create({
      data: { taskId: taskB, author: 'Rowan', body: 'projection revision probe comment' }
    });

    // A write to B must not advance A's revision. This is exactly what a
    // global revision would do, and what makes AC4 unsatisfiable.
    expect(await readRevision(taskA)).toBe(aBefore);
    expect(await readRevision(taskB)).toBeGreaterThan(bBefore);
  });

  it('advances for the relations the projection reads: approvals and attention owners', async () => {
    const taskA = await createTask('relation-a');
    const before = await readRevision(taskA);

    await prisma.taskApproval.create({
      data: { taskId: taskA, type: 'spec', owner: 'Tom', state: 'approved' }
    });
    const afterApproval = await readRevision(taskA);
    expect(afterApproval).toBeGreaterThan(before);

    await prisma.taskAttentionOwner.create({
      data: { taskId: taskA, owner: 'Quinn', position: 0 }
    });
    expect(await readRevision(taskA)).toBeGreaterThan(afterApproval);
  });

  it('answers 304 with no body when the validator matches (AC3)', async () => {
    const id = await createTask('conditional');
    const app = createApp();

    const first = await authedRequest(app).get(`/api/v1/tasks/${id}/workflow-projection`);
    expect(first.status).toBe(200);
    const etag = first.headers.etag;
    expect(etag).toMatch(/^W\/"tasks-projection-v1-\d+-[0-9a-f]{16}-[0-9a-f]{16}"$/);

    const second = await authedRequest(app)
      .get(`/api/v1/tasks/${id}/workflow-projection`)
      .set('If-None-Match', etag);
    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.body).toEqual({});
    expect(second.text ?? '').toBe('');
  });

  it('answers 200 with fresh content after the task changed (AC3)', async () => {
    const id = await createTask('changed');
    const app = createApp();

    const first = await authedRequest(app).get(`/api/v1/tasks/${id}/workflow-projection`);
    expect(first.status).toBe(200);
    const etag = first.headers.etag;

    await prisma.taskComment.create({
      data: { taskId: id, author: 'Rowan', body: 'projection revision change probe' }
    });

    const after = await authedRequest(app)
      .get(`/api/v1/tasks/${id}/workflow-projection`)
      .set('If-None-Match', etag);
    expect(after.status).toBe(200);
    expect(after.headers.etag).not.toBe(etag);
    expect(after.body.data.id).toBe(id);
  });

  it('does not invalidate another task validator when a different task changes (AC4)', async () => {
    const taskA = await createTask('isolated-a');
    const taskB = await createTask('isolated-b');
    const app = createApp();

    const first = await authedRequest(app).get(`/api/v1/tasks/${taskA}/workflow-projection`);
    expect(first.status).toBe(200);
    const etagA = first.headers.etag;

    // A write to B.
    await prisma.taskComment.create({
      data: { taskId: taskB, author: 'Rowan', body: 'projection revision isolated probe' }
    });

    // A still answers 304: B's write did not touch A's revision.
    const second = await authedRequest(app)
      .get(`/api/v1/tasks/${taskA}/workflow-projection`)
      .set('If-None-Match', etagA);
    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etagA);

    // B answers 200 with fresh content: its own revision did advance.
    const third = await authedRequest(app).get(`/api/v1/tasks/${taskB}/workflow-projection`);
    expect(third.status).toBe(200);
  });

  it('answers 404 for a task that does not exist', async () => {
    const app = createApp();
    const response = await authedRequest(app).get(
      '/api/v1/tasks/99999999-9999-9999-9999-999999999999/workflow-projection'
    );
    expect(response.status).toBe(404);
  });

  // --- PR #1248 deep review: the two invalidation gaps the first migration
  // --- left open (a renamed tag, and a changed dependency).

  it('advances the revision of every task carrying a renamed tag', async () => {
    // The projection carries the tag NAME, so `UPDATE "Tag" SET "name" = ...`
    // changes the payload of every task carrying that tag. Without a trigger
    // on "Tag" the server kept answering 304 with the old tag name.
    const id = await createTask('tag-carrier');
    const name = `projection-revision-tag-${Date.now()}`;
    const tag = await prisma.tag.create({ data: { name } });
    await prisma.taskTag.create({ data: { taskId: id, tagId: tag.id } });

    const before = await readRevision(id);
    await prisma.tag.update({ where: { id: tag.id }, data: { name: `${name}-renamed` } });
    expect(await readRevision(id)).toBeGreaterThan(before);

    await prisma.tag.delete({ where: { id: tag.id } });
  });

  it('advances the revision of a task whose dependency changed', async () => {
    // The projection embeds the dependency's live state and derives
    // `dependencyBlocked` from the dependency's status, so a write to the
    // dependency changes this task's payload.
    const dependent = await createTask('dependent');
    const dependency = await createTask('dependency');
    await prisma.taskDependency.create({
      data: { taskId: dependent, dependsOnId: dependency }
    });

    const before = await readRevision(dependent);
    await prisma.task.update({ where: { id: dependency }, data: { status: 'done' } });
    expect(await readRevision(dependent)).toBeGreaterThan(before);
  });

  it('never answers 304 for a payload whose dependency changed', async () => {
    // The end-to-end shape of the stale-dependency bug: the client holds a
    // validator, the dependency changes, and the server must not answer 304
    // with the old dependency state.
    const dependent = await createTask('http-dependent');
    const dependency = await createTask('http-dependency');
    await prisma.taskDependency.create({
      data: { taskId: dependent, dependsOnId: dependency }
    });
    const app = createApp();

    const first = await authedRequest(app).get(
      `/api/v1/tasks/${dependent}/workflow-projection`
    );
    expect(first.status).toBe(200);
    const etag = first.headers.etag;

    await prisma.task.update({ where: { id: dependency }, data: { status: 'done' } });

    const second = await authedRequest(app)
      .get(`/api/v1/tasks/${dependent}/workflow-projection`)
      .set('If-None-Match', etag);
    expect(second.status).toBe(200);
    expect(second.headers.etag).not.toBe(etag);
    expect(second.body.data.dependencyBlocked).toBe(false);
  });

  it('answers 304 for a task whose dependency did not change', async () => {
    // The other side of the same edge: a write to an unrelated task must
    // still not invalidate this task's validator (AC4).
    const dependent = await createTask('http-dependent-stable');
    const dependency = await createTask('http-dependency-stable');
    await prisma.taskDependency.create({
      data: { taskId: dependent, dependsOnId: dependency }
    });
    const app = createApp();

    const first = await authedRequest(app).get(
      `/api/v1/tasks/${dependent}/workflow-projection`
    );
    expect(first.status).toBe(200);
    const etag = first.headers.etag;

    await prisma.taskComment.create({
      data: { taskId: dependency, author: 'Rowan', body: 'unrelated comment probe' }
    });

    const second = await authedRequest(app)
      .get(`/api/v1/tasks/${dependent}/workflow-projection`)
      .set('If-None-Match', etag);
    expect(second.status).toBe(304);
  });
});
