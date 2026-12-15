import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Clerk mock (pattern mirrors test/authPrincipal.test.ts) --------------
const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const ORIGINAL_CREDENTIALS = process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS;
const ORIGINAL_CLERK_USERS = process.env.TASKS_API_CLERK_AUTHORIZED_USERS;

const TOM_SERVICE_TOKEN = 'tom-service-token-long-enough';
const ASH_TOKEN = 'ash-service-token-long-enough';
const LOBSTER_TOKEN = 'lobster-service-token-long-enough';
const OTHER_SERVICE_TOKEN = 'other-service-token-long-enough-too';

// Set BEFORE the dynamic import of app.ts (module-load-time parse).
process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: TOM_SERVICE_TOKEN, actor: 'Tom', approvalTypes: ['spec', 'accepted', 'tech_design', 'qa_agent'] },
  { token: ASH_TOKEN, actor: 'Ash', approvalTypes: ['qa_agent'] },
  { token: LOBSTER_TOKEN, actor: 'feature_task_lobster', approvalTypes: ['qa_agent'] },
  // A service credential with no special qa_agent powers, used to prove
  // the fulfil guard denies every actor except feature_task_lobster, not
  // just "every human".
  { token: OTHER_SERVICE_TOKEN, actor: 'OtherService', approvalTypes: [] }
]);
process.env.CLERK_JWT_KEY = 'test-public-key';
process.env.TASKS_API_CLERK_ISSUER = 'https://clerk.example.test';
process.env.TASKS_API_CLERK_AUTHORIZED_PARTIES = 'https://tasks.example.test';
process.env.TASKS_API_CLERK_AUTHORIZED_USERS = JSON.stringify([
  { clerkUserId: 'user_tom', actor: 'Tom' },
  { clerkUserId: 'user_quinn', actor: 'Quinn' }
]);

const prismaMock: any = {
  task: { findUnique: vi.fn(), update: vi.fn() },
  taskApproval: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  taskComment: { create: vi.fn() },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  approvalSession: { findUnique: vi.fn() },
  $transaction: vi.fn()
};
vi.mock('../src/lib/prisma.ts', () => ({ prisma: prismaMock }));

const { createApp } = await import('../src/app.ts');

const TASK_ID = '22222222-2222-2222-2222-222222222222';
const REQUEST_ID = '33333333-3333-3333-3333-333333333333';
const OTHER_REQUEST_ID = '44444444-4444-4444-4444-444444444444';

const activeTask = {
  id: TASK_ID,
  status: 'doing',
  archivedAt: null,
  taskType: 'feature',
  workflowHandoffRoleId: null,
  workflowHandoffGate: null,
  workflowHandoffReason: null
};

function tomSessionAuth() {
  verifyTokenMock.mockResolvedValue({ sub: 'user_tom', iss: 'https://clerk.example.test' });
  return { Authorization: 'Bearer tom-clerk-session-jwt' };
}

function quinnSessionAuth() {
  verifyTokenMock.mockResolvedValue({ sub: 'user_quinn', iss: 'https://clerk.example.test' });
  return { Authorization: 'Bearer quinn-clerk-session-jwt' };
}

function serviceAuth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function pendingQaRow(overrides = {}) {
  return {
    id: 'approval-1',
    taskId: TASK_ID,
    type: 'qa_agent',
    owner: 'Ash',
    state: 'pending',
    approvedAt: new Date('2026-08-08T04:00:00Z'),
    revokedAt: null,
    note: null,
    verifiedPrNumber: null,
    verifiedPrHeadSha: null,
    verifiedAcSectionDigest: null,
    qaGrantSource: null,
    overrideRequestId: null,
    overrideRequestedBy: null,
    overrideRequestedAt: null,
    overrideReason: null,
    createdAt: new Date('2026-08-08T04:00:00Z'),
    updatedAt: new Date('2026-08-08T04:00:00Z'),
    ...overrides
  };
}

function freshPins(overrides = {}) {
  return {
    prNumber: 1234,
    headSha: 'aaaa111122223333444455556666777788889999',
    acSectionDigest: 'deadbeefcafebabe00112233445566778899aabbccddeeff0011223344556',
    ...overrides
  };
}

describe('qa_agent human-override routes (task 6e0bd691)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.approvalSession.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockImplementation(async (fn) => fn(prismaMock));
  });

  afterAll(() => {
    if (ORIGINAL_CREDENTIALS === undefined) delete process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS;
    else process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = ORIGINAL_CREDENTIALS;
    if (ORIGINAL_CLERK_USERS === undefined) delete process.env.TASKS_API_CLERK_AUTHORIZED_USERS;
    else process.env.TASKS_API_CLERK_AUTHORIZED_USERS = ORIGINAL_CLERK_USERS;
  });

  // --- Regression: no actor exception in the ordinary gate ----------------
  //
  // The whole point of this feature is that the override is a SEPARATE
  // path. A bare ordinary qa_agent POST — even from Tom, even over a live
  // Clerk session — must still be refused by evaluateQaAttestation exactly
  // as it always was.
  it('REGRESSION: a bare qa_agent POST from Tom (Clerk session) still returns QA_EVIDENCE_GATE_BLOCKED', async () => {
    const res = await request(createApp())
      .post(`/api/v1/tasks/${TASK_ID}/approvals`)
      .set(tomSessionAuth())
      .send({ type: 'qa_agent' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');
    expect(prismaMock.taskApproval.create).not.toHaveBeenCalled();
    expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
  });

  it('REGRESSION: a bare qa_agent POST from Tom (service credential) still returns QA_EVIDENCE_GATE_BLOCKED', async () => {
    const res = await request(createApp())
      .post(`/api/v1/tasks/${TASK_ID}/approvals`)
      .set(serviceAuth(TOM_SERVICE_TOKEN))
      .send({ type: 'qa_agent' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');
  });

  describe('POST /tasks/:id/approvals/qa_agent/override-requests', () => {
    const PATH = `/api/v1/tasks/${TASK_ID}/approvals/qa_agent/override-requests`;

    it('returns 401 AUTH_REQUIRED without credentials, before any DB access', async () => {
      const res = await request(createApp()).post(PATH).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_REQUIRED');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('returns 403 QA_OVERRIDE_FORBIDDEN for a non-Tom Clerk session (Quinn)', async () => {
      const res = await request(createApp()).post(PATH).set(quinnSessionAuth()).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('returns 403 QA_OVERRIDE_FORBIDDEN for Ash (service credential)', async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(ASH_TOKEN)).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
    });

    it('returns 403 QA_OVERRIDE_FORBIDDEN for the feature_task_lobster service credential', async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
    });

    it("returns 403 QA_OVERRIDE_FORBIDDEN even for Tom's own SERVICE credential — only a live Clerk session qualifies", async () => {
      // A service token with actor "Tom" must never be treated the same as
      // a live Clerk session for Tom — see requireQaOverrideRequester's
      // kind check in approvalAuth.ts.
      const res = await request(createApp()).post(PATH).set(serviceAuth(TOM_SERVICE_TOKEN)).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [undefined, 'missing'],
      ['', 'empty'],
      ['   ', 'whitespace-only'],
      ['x'.repeat(1001), 'too long'],
      [42, 'non-string']
    ])('returns 400 INVALID_OVERRIDE_REASON for a %s (%s) reason', async (reason, _label) => {
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_OVERRIDE_REASON');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('trims the reason before storing it', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.create.mockResolvedValue(pendingQaRow({ overrideReason: 'Reviewed the diff myself' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: '  Reviewed the diff myself  ' });
      expect(res.status).toBe(200);
      expect(prismaMock.taskApproval.create.mock.calls[0][0].data.overrideReason).toBe('Reviewed the diff myself');
    });

    it.each(['owner', 'requestedBy'])('returns 400 FORGEABLE_OVERRIDE_ACTOR when %s is supplied', async (field) => {
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'ok', [field]: 'SomeoneElse' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('FORGEABLE_OVERRIDE_ACTOR');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('returns 404 TASK_NOT_FOUND when the task does not exist', async () => {
      prismaMock.task.findUnique.mockResolvedValue(null);
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('TASK_NOT_FOUND');
    });

    it.each([
      { ...activeTask, status: 'done' },
      { ...activeTask, archivedAt: new Date() }
    ])('returns 409 TASK_IMMUTABLE for a done/archived task', async (task) => {
      prismaMock.task.findUnique.mockResolvedValue(task);
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TASK_IMMUTABLE');
      expect(prismaMock.taskApproval.create).not.toHaveBeenCalled();
      expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
    });

    it('returns 409 QA_OVERRIDE_NOT_REQUESTABLE when qa_agent is already approved', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(pendingQaRow({ state: 'approved', qaGrantSource: 'attested' }));
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'Reviewed personally' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_OVERRIDE_NOT_REQUESTABLE');
      expect(prismaMock.taskApproval.create).not.toHaveBeenCalled();
      expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
    });

    it('creates a pending qa_agent row with the server-derived request when none exists', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.create.mockResolvedValue(pendingQaRow({ overrideRequestedBy: 'Tom', overrideReason: 'Reviewed personally' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'Reviewed personally' });

      expect(res.status).toBe(200);
      const created = prismaMock.taskApproval.create.mock.calls[0][0].data;
      expect(created.taskId).toBe(TASK_ID);
      expect(created.type).toBe('qa_agent');
      // Default owner falls back to DEFAULT_APPROVAL_OWNERS.qa_agent ('Ash')
      // — the request does not change who the gate's routine owner is.
      expect(created.owner).toBe('Ash');
      expect(created.state).toBe('pending');
      expect(created.overrideRequestedBy).toBe('Tom');
      expect(created.overrideReason).toBe('Reviewed personally');
      expect(typeof created.overrideRequestId).toBe('string');
      expect(created.overrideRequestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(created.overrideRequestedAt).toBeInstanceOf(Date);

      expect(prismaMock.taskComment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          taskId: TASK_ID,
          author: 'Tom',
          body: expect.stringContaining('Reviewed personally')
        })
      });
      expect(prismaMock.taskChangeEvent.create).toHaveBeenCalledWith({
        data: { taskId: TASK_ID, kind: 'approval', actor: 'Tom' }
      });
    });

    it('updates an existing pending row, replacing a stale prior request', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        pendingQaRow({ overrideRequestId: OTHER_REQUEST_ID, overrideRequestedBy: 'Tom', overrideReason: 'old reason' })
      );
      prismaMock.taskApproval.update.mockResolvedValue(
        pendingQaRow({ overrideRequestedBy: 'Tom', overrideReason: 'new reason' })
      );
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'new reason' });

      expect(res.status).toBe(200);
      expect(prismaMock.taskApproval.create).not.toHaveBeenCalled();
      const updateArgs = prismaMock.taskApproval.update.mock.calls[0][0];
      expect(updateArgs.where).toEqual({ taskId_type: { taskId: TASK_ID, type: 'qa_agent' } });
      expect(updateArgs.data.overrideReason).toBe('new reason');
      expect(updateArgs.data.overrideRequestId).not.toBe(OTHER_REQUEST_ID);
    });

    it('is requestable against a previously-revoked qa_agent row', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(pendingQaRow({ state: 'revoked', revokedAt: new Date() }));
      prismaMock.taskApproval.update.mockResolvedValue(pendingQaRow({ state: 'revoked' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send({ reason: 'Re-reviewed after revocation' });
      expect(res.status).toBe(200);
      expect(prismaMock.taskApproval.update).toHaveBeenCalled();
    });
  });

  describe('POST /tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill', () => {
    const PATH = `/api/v1/tasks/${TASK_ID}/approvals/qa_agent/override-requests/${REQUEST_ID}/fulfill`;

    it('returns 401 AUTH_REQUIRED without credentials', async () => {
      const res = await request(createApp()).post(PATH).send(freshPins());
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_REQUIRED');
    });

    it("returns 403 QA_OVERRIDE_FORBIDDEN for Tom's own Clerk session", async () => {
      const res = await request(createApp()).post(PATH).set(tomSessionAuth()).send(freshPins());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it("returns 403 QA_OVERRIDE_FORBIDDEN for Tom's own SERVICE credential", async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(TOM_SERVICE_TOKEN)).send(freshPins());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
    });

    it('returns 403 QA_OVERRIDE_FORBIDDEN for Ash (the ordinary qa_agent writer)', async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(ASH_TOKEN)).send(freshPins());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
    });

    it('returns 403 QA_OVERRIDE_FORBIDDEN for an unrelated service credential', async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(OTHER_SERVICE_TOKEN)).send(freshPins());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
    });

    it('returns 400 INVALID_OVERRIDE_REQUEST_ID for a malformed requestId', async () => {
      const res = await request(createApp())
        .post(`/api/v1/tasks/${TASK_ID}/approvals/qa_agent/override-requests/not-a-uuid/fulfill`)
        .set(serviceAuth(LOBSTER_TOKEN))
        .send(freshPins());
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_OVERRIDE_REQUEST_ID');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [{ headSha: 'a'.repeat(40), acSectionDigest: 'deadbeef' }, 'missing prNumber'],
      [{ prNumber: 1234, acSectionDigest: 'deadbeef' }, 'missing headSha'],
      [{ prNumber: 1234, headSha: 'a'.repeat(40) }, 'missing acSectionDigest'],
      [{ prNumber: 0, headSha: 'a'.repeat(40), acSectionDigest: 'deadbeef' }, 'non-positive prNumber'],
      [{ prNumber: 1.5, headSha: 'a'.repeat(40), acSectionDigest: 'deadbeef' }, 'non-integer prNumber'],
      [{ prNumber: '1234', headSha: 'a'.repeat(40), acSectionDigest: 'deadbeef' }, 'string prNumber']
    ])('returns 400 INVALID_OVERRIDE_EVIDENCE for %s (%s)', async (body, _label) => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_OVERRIDE_EVIDENCE');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('returns 400 FORGEABLE_OVERRIDE_ACTOR when owner is supplied', async () => {
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send({ ...freshPins(), owner: 'SomeoneElse' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('FORGEABLE_OVERRIDE_ACTOR');
    });

    it('returns 404 TASK_NOT_FOUND when the task does not exist', async () => {
      prismaMock.task.findUnique.mockResolvedValue(null);
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('TASK_NOT_FOUND');
    });

    it.each([
      { ...activeTask, status: 'done' },
      { ...activeTask, archivedAt: new Date() }
    ])('returns 409 TASK_IMMUTABLE for a done/archived task', async (task) => {
      prismaMock.task.findUnique.mockResolvedValue(task);
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TASK_IMMUTABLE');
    });

    it('returns 409 QA_OVERRIDE_REQUEST_STALE when no qa_agent row exists', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_OVERRIDE_REQUEST_STALE');
      expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
    });

    it('returns 409 QA_OVERRIDE_REQUEST_STALE when the row has a different current request id', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        pendingQaRow({ overrideRequestId: OTHER_REQUEST_ID, overrideRequestedBy: 'Tom', overrideReason: 'x' })
      );
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_OVERRIDE_REQUEST_STALE');
      expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
    });

    it('returns 409 QA_OVERRIDE_REQUEST_STALE when an attested grant already raced and won', async () => {
      // Design contract: "An Ash attestation racing the request ... wins
      // ... Fulfillment then returns 409 QA_OVERRIDE_REQUEST_STALE." The
      // attested write clears overrideRequestId to null, so even presenting
      // the originally-issued requestId must not resurrect it.
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        pendingQaRow({ state: 'approved', qaGrantSource: 'attested', overrideRequestId: null, overrideRequestedBy: null, overrideReason: null })
      );
      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_OVERRIDE_REQUEST_STALE');
      expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
    });

    it('grants a human_override: owner=Tom, pins all three values, clears request fields, distinct comment', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        pendingQaRow({ overrideRequestId: REQUEST_ID, overrideRequestedBy: 'Tom', overrideReason: 'Reviewed personally' })
      );
      const pins = freshPins();
      prismaMock.taskApproval.update.mockResolvedValue(
        pendingQaRow({
          state: 'approved',
          owner: 'Tom',
          note: 'Reviewed personally',
          qaGrantSource: 'human_override',
          verifiedPrNumber: pins.prNumber,
          verifiedPrHeadSha: pins.headSha,
          verifiedAcSectionDigest: pins.acSectionDigest
        })
      );
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(pins);

      expect(res.status).toBe(200);
      expect(res.body.data.qaGrantSource).toBe('human_override');
      expect(res.body.data.owner).toBe('Tom');

      const writeArgs = prismaMock.taskApproval.update.mock.calls[0][0];
      expect(writeArgs.where).toEqual({ taskId_type: { taskId: TASK_ID, type: 'qa_agent' } });
      expect(writeArgs.data).toMatchObject({
        owner: 'Tom',
        note: 'Reviewed personally',
        state: 'approved',
        verifiedPrNumber: pins.prNumber,
        verifiedPrHeadSha: pins.headSha,
        verifiedAcSectionDigest: pins.acSectionDigest,
        qaGrantSource: 'human_override',
        overrideRequestId: null,
        overrideRequestedBy: null,
        overrideRequestedAt: null,
        overrideReason: null
      });

      // Distinct from the ordinary "Approval qa_agent approved by Ash."
      // wording in taskApprovals.ts's approvalAuditBody — this must name
      // the human override explicitly and carry Tom's original reason.
      expect(prismaMock.taskComment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          taskId: TASK_ID,
          author: 'Tom',
          body: expect.stringContaining('human override')
        })
      });
      const commentBody = prismaMock.taskComment.create.mock.calls[0][0].data.body;
      expect(commentBody).toContain('Reviewed personally');
      expect(commentBody).toContain(REQUEST_ID);

      expect(prismaMock.taskChangeEvent.create).toHaveBeenCalledWith({
        data: { taskId: TASK_ID, kind: 'approval', actor: 'Tom' }
      });
    });

    it('does not call task.update for the workflow handoff (qa_agent has no legacy handoff entry)', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        pendingQaRow({ overrideRequestId: REQUEST_ID, overrideRequestedBy: 'Tom', overrideReason: 'Reviewed personally' })
      );
      prismaMock.taskApproval.update.mockResolvedValue(pendingQaRow({ state: 'approved', qaGrantSource: 'human_override' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(PATH).set(serviceAuth(LOBSTER_TOKEN)).send(freshPins());
      expect(res.status).toBe(200);
      expect(prismaMock.task.update).not.toHaveBeenCalled();
    });
  });
});
