import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Route tests for the structured acceptance-criteria surface
 * (task `221d02ad`, M1b).
 *
 * Covers the four contract points of the M1b slice:
 *   1. `POST /tasks` accepts a structured criteria list and assigns the
 *      labels SERVER-SIDE by position.
 *   2. `GET /tasks/:id` carries the criteria.
 *   3. `PUT /tasks/:id/acceptance-criteria` replaces the set and REJECTS a
 *      set whose labels are not `AC1..ACn` in order.
 *   4. `PATCH /tasks/:id/acceptance-criteria/:criterionId` updates ONE
 *      criterion.
 *
 * The route-layer prisma mock pattern mirrors `taskAttentionOwnersRoute.test.ts`.
 */

process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  {
    token: 'integration-test-token-long-enough',
    actor: 'IntegrationTest',
    approvalTypes: []
  },
  {
    token: 'rowan-test-token-long-enough',
    actor: 'Rowan',
    approvalTypes: []
  }
]);

const TASK_ID = '11111111-1111-1111-1111-111111111111';

const prismaMock = {
  task: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskAcceptanceCriterion: {
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn()
  },
  taskApproval: {
    create: vi.fn()
  },
  taskComment: {
    create: vi.fn()
  },
  taskProjectionRevision: {
    findUnique: vi.fn()
  },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  $queryRaw: vi.fn(async (query) => {
    const ids = (query?.values ?? []).filter((value) => typeof value === 'string');
    return ids.map((taskId) => ({ taskId, blocksQa: false }));
  }),
  tag: {
    upsert: vi.fn()
  },
  $transaction: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');

const ROWAN_TOKEN = 'rowan-test-token-long-enough';
function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function criterionFixture(overrides = {}) {
  return {
    id: 'criterion-1',
    taskId: TASK_ID,
    label: 'AC1',
    text: 'The acceptance criteria are a structured field',
    status: 'pending',
    position: 0,
    createdAt: new Date('2027-01-01T00:00:00Z'),
    updatedAt: new Date('2027-01-01T00:00:00Z'),
    ...overrides
  };
}

function taskFixture(overrides = {}) {
  return {
    id: TASK_ID,
    title: 'Structured acceptance criteria',
    description: null,
    status: 'doing',
    statusChangedAt: new Date('2027-01-01T00:00:00.000Z'),
    priority: 'high',
    assignee: 'Rowan',
    dueAt: null,
    completedAt: null,
    archivedAt: null,
    blocked: false,
    createdAt: new Date('2027-01-01T00:00:00.000Z'),
    updatedAt: new Date('2027-01-01T00:00:00.000Z'),
    taskType: 'feature',
    specChecksum: null,
    workflowHandoffRoleId: null,
    workflowHandoffGate: null,
    workflowHandoffReason: null,
    tags: [],
    approvals: [],
    dependsOn: [],
    dependencies: [],
    attentionOwners: [],
    acceptanceCriteria: [],
    ...overrides
  };
}

describe('structured acceptance criteria (task 221d02ad, M1b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn) => fn(prismaMock));
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({ taskId: TASK_ID, revision: 7 });
  });

  describe('POST /tasks', () => {
    it('creates the criteria with server-assigned labels and stores the digest', async () => {
      prismaMock.task.create.mockImplementation(async (args) => taskFixture({
        acceptanceCriteria: args.data.acceptanceCriteria.create.map((criterion, index) =>
          criterionFixture({ ...criterion, id: `criterion-${index + 1}` })
        )
      }));

      const response = await request(createApp())
        .post('/api/v1/tasks')
        .set(auth(ROWAN_TOKEN))
        .send({
          title: 'Structured acceptance criteria',
          taskType: 'feature',
          acceptanceCriteria: [
            { text: 'First criterion' },
            { text: 'Second criterion', status: 'met' }
          ]
        });

      expect(response.status).toBe(201);
      const createArgs = prismaMock.task.create.mock.calls[0][0];
      // Labels are assigned by the server, by position — the payload's
      // labels are not trusted and are not even read.
      expect(createArgs.data.acceptanceCriteria.create).toEqual([
        { label: 'AC1', text: 'First criterion', status: 'pending', position: 0 },
        { label: 'AC2', text: 'Second criterion', status: 'met', position: 1 }
      ]);
      expect(createArgs.data.acDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(response.body.data.acceptanceCriteria).toEqual([
        {
          id: 'criterion-1',
          label: 'AC1',
          text: 'First criterion',
          status: 'pending',
          position: 0
        },
        {
          id: 'criterion-2',
          label: 'AC2',
          text: 'Second criterion',
          status: 'met',
          position: 1
        }
      ]);
    });

    it('accepts a code task whose criteria live in the structured field, not the description', async () => {
      prismaMock.task.create.mockImplementation(async () => taskFixture());

      const response = await request(createApp())
        .post('/api/v1/tasks')
        .set(auth(ROWAN_TOKEN))
        .send({
          title: 'Structured acceptance criteria',
          taskType: 'code',
          description: 'No markdown acceptance criteria here at all.',
          acceptanceCriteria: [{ text: 'A structured criterion' }]
        });

      // The AC-coverage requirement (task 14c91c63) is satisfied by the
      // STRUCTURED list, so the description is not asked to carry one.
      expect(response.status).toBe(201);
    });

    it('still rejects a code task with neither structured nor described criteria', async () => {
      const response = await request(createApp())
        .post('/api/v1/tasks')
        .set(auth(ROWAN_TOKEN))
        .send({
          title: 'Structured acceptance criteria',
          taskType: 'code',
          description: 'No markdown acceptance criteria here at all.'
        });

      expect(response.status).toBe(400);
      expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    });

    it('rejects an unknown status', async () => {
      const response = await request(createApp())
        .post('/api/v1/tasks')
        .set(auth(ROWAN_TOKEN))
        .send({
          title: 'Structured acceptance criteria',
          acceptanceCriteria: [{ text: 'A criterion', status: 'done' }]
        });

      expect(response.status).toBe(400);
      expect(response.body?.error?.code).toBe('INVALID_AC_STATUS');
      expect(prismaMock.task.create).not.toHaveBeenCalled();
    });

    it('rejects a criterion with empty text', async () => {
      const response = await request(createApp())
        .post('/api/v1/tasks')
        .set(auth(ROWAN_TOKEN))
        .send({
          title: 'Structured acceptance criteria',
          acceptanceCriteria: [{ text: '   ' }]
        });

      expect(response.status).toBe(400);
      expect(response.body?.error?.code).toBe('INVALID_ACCEPTANCE_CRITERIA');
    });
  });

  describe('GET /tasks/:id', () => {
    it('carries the criteria', async () => {
      prismaMock.task.findFirst.mockResolvedValue(taskFixture({
        acceptanceCriteria: [
          criterionFixture(),
          criterionFixture({
            id: 'criterion-2',
            label: 'AC2',
            text: 'Second criterion',
            status: 'met',
            position: 1
          })
        ]
      }));

      const response = await request(createApp())
        .get(`/api/v1/tasks/${TASK_ID}`)
        .set(auth(ROWAN_TOKEN));

      expect(response.status).toBe(200);
      expect(response.body.data.acceptanceCriteria).toEqual([
        {
          id: 'criterion-1',
          label: 'AC1',
          text: 'The acceptance criteria are a structured field',
          status: 'pending',
          position: 0
        },
        {
          id: 'criterion-2',
          label: 'AC2',
          text: 'Second criterion',
          status: 'met',
          position: 1
        }
      ]);
    });

    it('carries an empty array when the task has no criteria', async () => {
      prismaMock.task.findFirst.mockResolvedValue(taskFixture({ acceptanceCriteria: [] }));

      const response = await request(createApp())
        .get(`/api/v1/tasks/${TASK_ID}`)
        .set(auth(ROWAN_TOKEN));

      expect(response.status).toBe(200);
      expect(response.body.data.acceptanceCriteria).toEqual([]);
    });
  });

  describe('PUT /tasks/:id/acceptance-criteria', () => {
    it('rejects a set whose labels are not AC1..ACn in order', async () => {
      const response = await request(createApp())
        .put(`/api/v1/tasks/${TASK_ID}/acceptance-criteria`)
        .set(auth(ROWAN_TOKEN))
        .send({
          acceptanceCriteria: [
            { label: 'AC2', text: 'Out of order' },
            { label: 'AC1', text: 'Also out of order' }
          ]
        });

      expect(response.status).toBe(400);
      expect(response.body?.error?.code).toBe('INVALID_ACCEPTANCE_CRITERIA');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('updates a surviving label in place and deletes the labels it dropped', async () => {
      prismaMock.task.findFirst.mockResolvedValue({
        id: TASK_ID,
        acceptanceCriteria: [
          criterionFixture(),
          criterionFixture({ id: 'criterion-2', label: 'AC2', text: 'Second criterion', position: 1 })
        ]
      });
      prismaMock.taskAcceptanceCriterion.findMany.mockResolvedValue([
        criterionFixture({ text: 'First criterion, revised' }),
        criterionFixture({ id: 'criterion-2', label: 'AC2', text: 'Second criterion', position: 1 })
      ]);

      const response = await request(createApp())
        .put(`/api/v1/tasks/${TASK_ID}/acceptance-criteria`)
        .set(auth(ROWAN_TOKEN))
        .send({
          acceptanceCriteria: [
            { label: 'AC1', text: 'First criterion, revised' },
            { label: 'AC2', text: 'Second criterion' }
          ]
        });

      expect(response.status).toBe(200);
      // The surviving row is UPDATED, not recreated: its id stays stable for
      // a client that PATCHes one criterion by id.
      expect(prismaMock.taskAcceptanceCriterion.update).toHaveBeenCalledWith({
        where: { id: 'criterion-1' },
        data: { text: 'First criterion, revised', status: 'pending', position: 0 }
      });
      expect(prismaMock.taskAcceptanceCriterion.deleteMany).not.toHaveBeenCalled();
      expect(response.body.data.acceptanceCriteria).toHaveLength(2);
      expect(response.body.data.acDigest).toMatch(/^[a-f0-9]{64}$/);
    });

    it('deletes the labels the incoming set dropped', async () => {
      prismaMock.task.findFirst.mockResolvedValue({
        id: TASK_ID,
        acceptanceCriteria: [
          criterionFixture(),
          criterionFixture({ id: 'criterion-2', label: 'AC2', text: 'Second criterion', position: 1 })
        ]
      });
      prismaMock.taskAcceptanceCriterion.findMany.mockResolvedValue([criterionFixture()]);

      const response = await request(createApp())
        .put(`/api/v1/tasks/${TASK_ID}/acceptance-criteria`)
        .set(auth(ROWAN_TOKEN))
        .send({
          acceptanceCriteria: [{ label: 'AC1', text: 'The acceptance criteria are a structured field' }]
        });

      expect(response.status).toBe(200);
      expect(prismaMock.taskAcceptanceCriterion.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['criterion-2'] } }
      });
    });

    it('answers 404 for a task that does not exist', async () => {
      prismaMock.task.findFirst.mockResolvedValue(null);

      const response = await request(createApp())
        .put(`/api/v1/tasks/${TASK_ID}/acceptance-criteria`)
        .set(auth(ROWAN_TOKEN))
        .send({ acceptanceCriteria: [] });

      expect(response.status).toBe(404);
      expect(response.body?.error?.code).toBe('TASK_NOT_FOUND');
    });
  });

  describe('PATCH /tasks/:id/acceptance-criteria/:criterionId', () => {
    it('updates exactly one criterion and recomputes the digest', async () => {
      prismaMock.task.findFirst.mockResolvedValue({
        id: TASK_ID,
        acceptanceCriteria: [
          criterionFixture(),
          criterionFixture({ id: 'criterion-2', label: 'AC2', text: 'Second criterion', position: 1 })
        ]
      });
      prismaMock.taskAcceptanceCriterion.findMany.mockResolvedValue([
        criterionFixture({ status: 'met' }),
        criterionFixture({ id: 'criterion-2', label: 'AC2', text: 'Second criterion', position: 1 })
      ]);

      const response = await request(createApp())
        .patch(`/api/v1/tasks/${TASK_ID}/acceptance-criteria/criterion-1`)
        .set(auth(ROWAN_TOKEN))
        .send({ status: 'met' });

      expect(response.status).toBe(200);
      expect(prismaMock.taskAcceptanceCriterion.update).toHaveBeenCalledWith({
        where: { id: 'criterion-1' },
        data: { status: 'met' }
      });
      expect(response.body.data.acceptanceCriteria[0].status).toBe('met');
      expect(response.body.data.acDigest).toMatch(/^[a-f0-9]{64}$/);
    });

    it('answers 404 for a criterion that is not on this task', async () => {
      prismaMock.task.findFirst.mockResolvedValue({
        id: TASK_ID,
        acceptanceCriteria: [criterionFixture()]
      });

      const response = await request(createApp())
        .patch(`/api/v1/tasks/${TASK_ID}/acceptance-criteria/criterion-404`)
        .set(auth(ROWAN_TOKEN))
        .send({ status: 'met' });

      expect(response.status).toBe(404);
      expect(response.body?.error?.code).toBe('ACCEPTANCE_CRITERION_NOT_FOUND');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('rejects an unknown status', async () => {
      prismaMock.task.findFirst.mockResolvedValue({
        id: TASK_ID,
        acceptanceCriteria: [criterionFixture()]
      });

      const response = await request(createApp())
        .patch(`/api/v1/tasks/${TASK_ID}/acceptance-criteria/criterion-1`)
        .set(auth(ROWAN_TOKEN))
        .send({ status: 'done' });

      expect(response.status).toBe(400);
      expect(response.body?.error?.code).toBe('INVALID_AC_STATUS');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });
  });
});
