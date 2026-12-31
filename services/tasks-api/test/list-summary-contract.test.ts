import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authedRequest } from './helpers/auth';

/**
 * The bounded list contract for `GET /api/v1/tasks` (task `f597a4a3`,
 * AC2 + AC3).
 *
 * Two properties are pinned here:
 *
 * 1. **The list payload is the summary and only the summary.** The board
 *    polls this route continuously; every field the summary does not carry
 *    is a field the database does not have to re-read and re-ship on every
 *    poll. The detail contract (`GET /tasks/:id`) keeps the complete data.
 * 2. **An unchanged board can be answered without the list query.** A
 *    matching `If-None-Match` answers `304` after reading one small
 *    revision row, so the collection query never runs.
 */

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskListRevision: {
    findUnique: vi.fn()
  },
  taskProjectionRevision: {
    findUnique: vi.fn()
  },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  $transaction: vi.fn(),
  $queryRaw: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');
const { TASK_SUMMARY_KEYS } = await import('../src/routes/tasks/_summary.ts');

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Task',
    description: 'A long description that must not reach the list payload',
    status: 'doing',
    statusChangedAt: new Date('2026-03-01T00:00:00.000Z'),
    priority: 'medium',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    specChecksum: 'a'.repeat(64),
    createdAt: new Date('2026-03-01T00:00:00.000Z'),
    updatedAt: new Date('2026-03-02T00:00:00.000Z'),
    taskType: 'code',
    tags: [{ tag: { id: 'tag-1', name: 'egress' } }],
    comments: [{ id: 'c-1', author: 'Rowan', body: 'note', createdAt: new Date(), updatedAt: new Date() }],
    approvals: [{ id: 'a-1', type: 'qa_agent', owner: 'Ash', state: 'pending', createdAt: new Date(), updatedAt: new Date() }],
    attentionOwners: [{ id: 'ao-1', owner: 'Quinn', position: 0, createdAt: new Date() }],
    dependencies: [
      {
        dependsOn: {
          id: '22222222-2222-2222-2222-222222222222',
          title: 'Dependency',
          status: 'doing',
          completedAt: null
        }
      }
    ],
    ...overrides
  };
}

const SUMMARY_KEY_SET = new Set(TASK_SUMMARY_KEYS);

describe('GET /api/v1/tasks — bounded summary contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 42n });
    // The durable PER-TASK revision row (task ea61dc67, AC3). The detail
    // route reads it before the full detail query, so a task that exists has
    // a revision row.
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({ taskId: 'x', revision: 1n });
    prismaMock.task.findMany.mockResolvedValue([task()]);
  });

  it('returns exactly the summary fields and nothing else', async () => {
    const response = await authedRequest(createApp()).get('/api/v1/tasks');

    expect(response.status).toBe(200);
    expect(Object.keys(response.body.data[0]).sort()).toEqual([...SUMMARY_KEY_SET].sort());
    expect(response.body.data[0]).toMatchObject({
      id: '11111111-1111-1111-1111-111111111111',
      title: '💻 Task',
      status: 'doing',
      assignee: 'Rowan',
      taskType: 'code',
      blocked: false,
      tags: ['egress']
    });
    // Full relation rows remain detail-only; only compact card values ship.
    const row = response.body.data[0];
    expect(row).toMatchObject({
      dependencyBlocked: true,
      attentionOwners: ['Quinn']
    });
    expect(row.workflowGates).toEqual([
      expect.objectContaining({ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' })
    ]);
    expect(row.description).toBeUndefined();
    expect(row.comments).toBeUndefined();
    expect(row.approvals).toBeUndefined();
    expect(row.attentionOwnerDetails).toBeUndefined();
    expect(row.dependsOn).toBeUndefined();
    expect(row.dependsOnIds).toBeUndefined();
    expect(row.specChecksum).toBeUndefined();
  });

  it('reads the summary projection instead of the full task contract', async () => {
    await authedRequest(createApp()).get('/api/v1/tasks');

    const query = prismaMock.task.findMany.mock.calls.at(-1)?.[0];
    expect(query?.select).toBeDefined();
    expect(query?.include).toBeUndefined();
    expect(Object.keys(query?.select ?? {}).sort()).toEqual(
      [
        'archivedAt',
        'assignee',
        'blocked',
        'completedAt',
        'createdAt',
        'dependencies',
        'dueAt',
        'id',
        'attentionOwners',
        'approvals',
        'priority',
        'status',
        'statusChangedAt',
        'tags',
        'taskType',
        'title',
        'updatedAt'
      ].sort()
    );
  });

  it('keeps the complete contract on the detail endpoint', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());

    const response = await authedRequest(createApp()).get('/api/v1/tasks/11111111-1111-1111-1111-111111111111');

    expect(response.status).toBe(200);
    expect(response.body.data.description).toContain('long description');
    expect(response.body.data.comments).toHaveLength(1);
    expect(response.body.data.approvals).toHaveLength(1);
    expect(response.body.data.attentionOwners).toEqual(['Quinn']);
    expect(response.body.data.dependsOnIds).toEqual(['22222222-2222-2222-2222-222222222222']);
  });
});

describe('GET /api/v1/tasks — conditional reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 42n });
    // The durable PER-TASK revision row (task ea61dc67, AC3). The detail
    // route reads it before the full detail query, so a task that exists has
    // a revision row.
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({ taskId: 'x', revision: 1n });
    prismaMock.task.findMany.mockResolvedValue([task()]);
  });

  it('sends a weak ETag plus private cache headers', async () => {
    const response = await authedRequest(createApp()).get('/api/v1/tasks');

    expect(response.status).toBe(200);
    expect(response.headers.etag).toMatch(/^W\/"tasks-summary-v2-42-[0-9a-f]{16}-[0-9a-f]{16}"$/);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.headers.vary).toContain('Authorization');
  });

  it('answers 304 without running the list query when the validator matches', async () => {
    const first = await authedRequest(createApp()).get('/api/v1/tasks');
    const etag = first.headers.etag;

    prismaMock.task.findMany.mockClear();
    prismaMock.taskListRevision.findUnique.mockClear();

    const second = await authedRequest(createApp())
      .get('/api/v1/tasks')
      .set('If-None-Match', etag);

    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.body).toEqual({});
    // The collection query never ran — only the revision row was read.
    expect(prismaMock.task.findMany).not.toHaveBeenCalled();
    expect(prismaMock.taskListRevision.findUnique).toHaveBeenCalledTimes(1);
  });

  it('treats an unknown or malformed validator as a cache miss', async () => {
    const unknown = await authedRequest(createApp())
      .get('/api/v1/tasks')
      .set('If-None-Match', 'W/"tasks-summary-v1-41-deadbeefdeadbeef"');
    expect(unknown.status).toBe(200);

    const malformed = await authedRequest(createApp())
      .get('/api/v1/tasks')
      .set('If-None-Match', 'not-a-tag');
    expect(malformed.status).toBe(200);

    expect(prismaMock.task.findMany).toHaveBeenCalledTimes(2);
  });

  it('matches a weak validator against a strong one and against a list of tags', async () => {
    const first = await authedRequest(createApp()).get('/api/v1/tasks');
    // `W/"opaque"` -> `opaque`
    const opaque = first.headers.etag.slice(3, -1);

    const strong = await authedRequest(createApp())
      .get('/api/v1/tasks')
      .set('If-None-Match', `"${opaque}"`);
    expect(strong.status).toBe(304);

    const listed = await authedRequest(createApp())
      .get('/api/v1/tasks')
      .set('If-None-Match', `W/"other", ${first.headers.etag}`);
    expect(listed.status).toBe(304);
  });

  it('gives different queries different validators', async () => {
    const plain = await authedRequest(createApp()).get('/api/v1/tasks');
    const filtered = await authedRequest(createApp()).get('/api/v1/tasks?status=open');

    expect(plain.headers.etag).not.toBe(filtered.headers.etag);

    const reused = await authedRequest(createApp())
      .get('/api/v1/tasks?status=open')
      .set('If-None-Match', plain.headers.etag);
    expect(reused.status).toBe(200);
  });

  it('fails loudly when the durable revision row is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.taskListRevision.findUnique.mockResolvedValue(null);

    const response = await authedRequest(createApp()).get('/api/v1/tasks');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' }
    });
    expect(prismaMock.task.findMany).not.toHaveBeenCalled();
  });
});
