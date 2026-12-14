import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { authedRequest } from './helpers/auth';

/**
 * Real-DB integration test for `GET /api/v1/tasks?q=<full task UUID>`
 * (task `9c1ac684` — "Tasks app search does not find tasks by full UUID").
 *
 * `Task.id` is a native PostgreSQL UUID. A mocked Prisma client can only
 * prove that the route *builds* an id clause; it cannot prove that
 * PostgreSQL compares a UUID column against that clause, nor that an
 * uppercase UUID resolves to the same row. This test writes a row through
 * the real database and reads it back through the real route.
 *
 * The seeded task owns a test-only UUID and a unique title/tag, so the test
 * cleans up exactly its own rows and never touches production data.
 */

const { prisma } = await import('../src/lib/prisma.ts');

const SEED_UUID = '9c1ac684-5662-4c85-a88a-63abe236f0c6';
const SEED_TITLE = 'uuid-search-probe-title-row';
const SEED_DESCRIPTION = 'uuid-search-probe-description-row';
const SEED_TAG = 'uuid-search-probe-tag-9c1ac684';
const UNKNOWN_UUID = '00000000-0000-4000-8000-00000000abcd';

const app = createApp();

beforeAll(async () => {
  // Create the row with an explicit UUID so the search term is known up
  // front. `id` is `@default(uuid())`, so it is not writable through a
  // nested create; the id is set on the task itself.
  await prisma.task.upsert({
    where: { id: SEED_UUID },
    update: {},
    create: {
      id: SEED_UUID,
      title: SEED_TITLE,
      description: SEED_DESCRIPTION,
      status: 'open',
      priority: 'medium',
      taskType: 'code'
    }
  });
  await prisma.tag.upsert({ where: { name: SEED_TAG }, update: {}, create: { name: SEED_TAG } });
  const tag = await prisma.tag.findUnique({ where: { name: SEED_TAG } });
  if (!tag) throw new Error(`tag ${SEED_TAG} is missing`);
  await prisma.taskTag.upsert({
    where: { taskId_tagId: { taskId: SEED_UUID, tagId: tag.id } },
    update: {},
    create: { taskId: SEED_UUID, tagId: tag.id }
  });
});

afterAll(async () => {
  await prisma.taskTag.deleteMany({ where: { taskId: SEED_UUID } });
  await prisma.task.deleteMany({ where: { id: SEED_UUID } });
  await prisma.tag.deleteMany({ where: { name: SEED_TAG } });
  await prisma.$disconnect();
});

async function search(q: string, extra: Record<string, string> = {}) {
  const response = await authedRequest(app)
    .get('/api/v1/tasks')
    .query({ q, ...extra });
  expect(response.status).toBe(200);
  return response.body.data as Array<{ id: string; title: string }>;
}

describe('GET /api/v1/tasks — full-UUID search against a real database', () => {
  it('returns the task for its full UUID (AC1)', async () => {
    const data = await search(SEED_UUID);
    expect(data.map((row) => row.id)).toContain(SEED_UUID);
    expect(data.find((row) => row.id === SEED_UUID)?.title).toContain(SEED_TITLE);
  });

  it('returns the same task for an uppercase UUID (AC2)', async () => {
    const data = await search(SEED_UUID.toUpperCase());
    expect(data.map((row) => row.id)).toContain(SEED_UUID);
  });

  it('still finds the task by title and by description (AC2)', async () => {
    expect((await search(SEED_TITLE)).map((row) => row.id)).toContain(SEED_UUID);
    expect((await search(SEED_DESCRIPTION)).map((row) => row.id)).toContain(SEED_UUID);
  });

  it('still finds the task by its independent tag filter (AC2)', async () => {
    const data = await search(SEED_UUID, { tag: SEED_TAG });
    expect(data.map((row) => row.id)).toContain(SEED_UUID);
  });

  it('returns an empty list for an unknown valid UUID (AC3)', async () => {
    const data = await search(UNKNOWN_UUID);
    expect(data).toEqual([]);
  });

  it('does not match a partial UUID (AC3)', async () => {
    // The seed title and description deliberately do not contain the UUID, so
    // a partial term can only match through the id branch — which must not be
    // emitted for a partial UUID.
    const data = await search(SEED_UUID.slice(0, 8));
    expect(data.map((row) => row.id)).not.toContain(SEED_UUID);
  });
});
