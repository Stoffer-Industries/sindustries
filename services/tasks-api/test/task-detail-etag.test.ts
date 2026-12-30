import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authedRequest } from './helpers/auth';
import {
  buildDetailEtag,
  buildListEtag,
  buildProjectionEtag,
  DETAIL_ETAG_CONTRACT_VERSION,
  LIST_ETAG_CONTRACT_VERSION,
  PROJECTION_ETAG_CONTRACT_VERSION,
  ifNoneMatchMatches
} from '../src/routes/tasks/_etag.ts';

/**
 * Contract tests for the DETAIL route's conditional read
 * (task `ea61dc67`, AC3 — the server half of the conditional read).
 *
 * The detail route is the one the Lobster's Rust client actually calls
 * (`api_get_task` -> `GET /tasks/:id`). Before this change the route carried
 * no validator, so every one of the ~565 board-sweep reads paid for the full
 * comment thread.
 *
 * Two layers are pinned here:
 *
 *  1. The validator's SHAPE (`buildDetailEtag`) — pure functions, no
 *     database, no HTTP.
 *  2. The ROUTE's contract — the revision row is read BEFORE the heavy
 *     detail query, so a matching `If-None-Match` answers `304` without the
 *     comment thread ever being loaded.
 *
 * The trigger behaviour (which writes advance which task's revision) is
 * covered by `task-projection-revision.integration.test.ts` against a real
 * database; the detail route reads the SAME per-task revision row, so that
 * coverage carries over.
 */

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskDependency: {
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn()
  },
  taskComment: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn()
  },
  taskApproval: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskTag: {
    deleteMany: vi.fn(),
    createMany: vi.fn()
  },
  tag: {
    findMany: vi.fn(),
    upsert: vi.fn()
  },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  taskListRevision: { findUnique: vi.fn() },
  taskProjectionRevision: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');

const TASK_ID = '11111111-1111-1111-1111-111111111111';

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_ID,
    title: 'Stop the Rust engine re-fetching task detail',
    description: 'a description',
    status: 'doing',
    statusChangedAt: new Date('2026-12-10T00:00:00.000Z'),
    priority: 'urgent',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    specChecksum: null,
    taskType: 'code',
    workflowHandoffRoleId: null,
    workflowHandoffGate: null,
    workflowHandoffReason: null,
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    tags: [],
    dependencies: [],
    comments: [],
    approvals: [],
    attentionOwners: [],
    ...overrides
  };
}

function factsRow(overrides: Record<string, unknown> = {}) {
  return {
    hasTechDesign: false,
    hasTechDesignWaiver: false,
    deliveryId: null,
    deliveryBody: null,
    deliveryAuthor: null,
    deliveryCreatedAt: null,
    deliveryUpdatedAt: null,
    progressId: null,
    progressBody: null,
    progressAuthor: null,
    progressCreatedAt: null,
    progressUpdatedAt: null,
    ...overrides
  };
}

describe('buildDetailEtag', () => {
  it('is a weak validator carrying the contract version, the per-task revision and the two hashes', () => {
    expect(buildDetailEtag(41, 'policy', 'scope')).toMatch(
      /^W\/"tasks-detail-v1-41-[0-9a-f]{16}-[0-9a-f]{16}"$/
    );
  });

  it('renders a bigint revision without losing precision', () => {
    expect(buildDetailEtag(9007199254740993n, 'policy', 'scope')).toContain(
      'tasks-detail-v1-9007199254740993-'
    );
  });

  it('changes when the revision changes', () => {
    expect(buildDetailEtag(41, 'policy', 'scope')).not.toBe(
      buildDetailEtag(42, 'policy', 'scope')
    );
  });

  it('changes when the authorization scope changes', () => {
    // Two scopes must never share a validator: a cache that ignores `Vary`
    // would otherwise hand one scope's body to another scope.
    expect(buildDetailEtag(41, 'policy', 'scope-a')).not.toBe(
      buildDetailEtag(41, 'policy', 'scope-b')
    );
  });

  it('changes when the representation changes (the approval policy)', () => {
    expect(buildDetailEtag(41, 'policy-a', 'scope')).not.toBe(
      buildDetailEtag(41, 'policy-b', 'scope')
    );
  });

  it('carries its own contract version, distinct from the list and projection contracts', () => {
    expect(buildDetailEtag(1, 'policy', 'scope')).toContain(DETAIL_ETAG_CONTRACT_VERSION);
    expect(DETAIL_ETAG_CONTRACT_VERSION).not.toBe(LIST_ETAG_CONTRACT_VERSION);
    expect(DETAIL_ETAG_CONTRACT_VERSION).not.toBe(PROJECTION_ETAG_CONTRACT_VERSION);
  });

  it('never satisfies the board list validator', () => {
    const listEtag = buildListEtag(41, 'status=open', 'policy-hash');
    expect(ifNoneMatchMatches(listEtag, buildDetailEtag(41, 'policy', 'scope'))).toBe(false);
    expect(ifNoneMatchMatches(buildDetailEtag(41, 'policy', 'scope'), listEtag)).toBe(false);
  });

  it('never satisfies the compact projection validator', () => {
    // The two routes read the SAME per-task revision, so without distinct
    // contract versions a projection validator would answer `304` on the
    // detail route — and the client would replay the projection as the
    // task detail, silently dropping every comment.
    const projectionEtag = buildProjectionEtag(41, 'policy', 'scope');
    expect(ifNoneMatchMatches(projectionEtag, buildDetailEtag(41, 'policy', 'scope'))).toBe(false);
    expect(ifNoneMatchMatches(buildDetailEtag(41, 'policy', 'scope'), projectionEtag)).toBe(false);
  });
});

describe('GET /api/v1/tasks/:id — conditional read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback) => callback(prismaMock));
    prismaMock.$queryRaw.mockImplementation(async (query) => {
      const sql = String(query.sql ?? query.text ?? '');
      if (sql.includes('delivery_evidence_blocks_qa')) {
        return [{ taskId: TASK_ID, blocksQa: false }];
      }
      if (sql.includes('AS "hasTechDesignWaiver"')) {
        return [{ taskId: TASK_ID, hasTechDesignWaiver: false }];
      }
      return [factsRow()];
    });
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 7n });
    // A task that exists has a revision row (the triggers create it with the
    // task and advance it on every write that can change the payload).
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({
      taskId: TASK_ID,
      revision: 1n
    });
    prismaMock.task.findFirst.mockResolvedValue(task());
    prismaMock.task.findUnique.mockResolvedValue({ id: TASK_ID });
  });

  it('answers 200 with a validator on the first read', async () => {
    const response = await authedRequest(createApp()).get(`/api/v1/tasks/${TASK_ID}`);

    expect(response.status).toBe(200);
    expect(response.headers.etag).toMatch(/^W\/"tasks-detail-v1-1-[0-9a-f]{16}-[0-9a-f]{16}"$/);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.headers.vary).toContain('Authorization');
    expect(response.body.data.id).toBe(TASK_ID);
  });

  it('answers 304 without running the detail query when the validator matches', async () => {
    const first = await authedRequest(createApp()).get(`/api/v1/tasks/${TASK_ID}`);
    expect(first.status).toBe(200);
    const etag = first.headers.etag;

    prismaMock.task.findFirst.mockClear();
    prismaMock.$queryRaw.mockClear();

    const second = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}`)
      .set('If-None-Match', etag);

    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.body).toEqual({});
    // The heavy detail query never ran — only the revision row was read, so
    // the comment thread was never loaded.
    expect(prismaMock.task.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('treats an unknown or malformed validator as a cache miss', async () => {
    const unknown = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}`)
      .set('If-None-Match', 'W/"tasks-detail-v1-999"');
    expect(unknown.status).toBe(200);

    const malformed = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}`)
      .set('If-None-Match', 'not-a-tag');
    expect(malformed.status).toBe(200);
  });

  it('never lets a compact projection validator answer the detail route', async () => {
    const projectionEtag = buildProjectionEtag(1n, 'policy', 'scope');
    const response = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}`)
      .set('If-None-Match', projectionEtag);

    expect(response.status).toBe(200);
    expect(response.body.data.id).toBe(TASK_ID);
  });

  it('fails loudly when the task exists but its revision row does not', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue(null);

    const response = await authedRequest(createApp()).get(`/api/v1/tasks/${TASK_ID}`);

    // A missing revision row is a deploy defect, not a cache miss: answering
    // without a validator would let a client hold a stale read forever.
    expect(response.status).toBe(500);
    expect(prismaMock.task.findFirst).not.toHaveBeenCalled();
  });

  it('still answers 404 for an unknown task id', async () => {
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue(null);
    prismaMock.task.findUnique.mockResolvedValue(null);

    const response = await authedRequest(createApp()).get(
      '/api/v1/tasks/33333333-3333-3333-3333-333333333333'
    );

    expect(response.status).toBe(404);
  });
});
