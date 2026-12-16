import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { authedRequest, INTEGRATION_TEST_BEARER } from './helpers/auth.ts';

/**
 * Real-DB integration test for the qa_agent human-override request/fulfil
 * routes (task `6e0bd691`, "Tom has no way to override the qa_agent gate
 * in the Tasks UI"). Registered in vitest.integration.config.ts and
 * excluded from the unit lane in vitest.config.ts, the same way
 * test/taskSearch.integration.test.ts is.
 *
 * A mocked Prisma client can prove the route layer builds the right
 * `where`/`data` shapes, but it cannot prove:
 *   - the `(taskId, type)` unique constraint actually makes the override
 *     request and the ordinary attested-grant write land on the SAME row,
 *     which is what makes "an attested grant racing a pending request wins,
 *     and the request becomes stale" a real database guarantee and not just
 *     an asserted mock behaviour;
 *   - the new `QaApprovalGrantSource` enum and the four `override*`
 *     columns the migration added round-trip through real Postgres;
 *   - a comment actually persists and is independently queryable.
 *
 * Only the identity boundary is simulated here (no real Clerk service is
 * reachable in this environment) — `@clerk/backend`'s `verifyToken` is
 * mocked to resolve a fixed Tom subject, the same technique
 * test/authPrincipal.test.ts uses. Everything downstream of that — the
 * route handlers, the Postgres writes, the unique-constraint race, the
 * comments — is real.
 *
 * This test seeds its own task row and comments/approvals, scoped to a
 * test-only UUID, and tears down exactly its own rows.
 */

const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const ASH_TOKEN = 'qa-override-it-ash-token-long-enough';
const LOBSTER_TOKEN = 'qa-override-it-lobster-token-long-enough';

process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: INTEGRATION_TEST_BEARER.replace(/^Bearer /, ''), actor: 'IntegrationTest', approvalTypes: [] },
  { token: ASH_TOKEN, actor: 'Ash', approvalTypes: ['qa_agent'] },
  { token: LOBSTER_TOKEN, actor: 'feature_task_lobster', approvalTypes: ['qa_agent'] }
]);
process.env.CLERK_JWT_KEY = 'qa-override-it-test-public-key';
process.env.TASKS_API_CLERK_ISSUER = 'https://clerk.example.test';
process.env.TASKS_API_CLERK_AUTHORIZED_PARTIES = 'https://tasks.example.test';
process.env.TASKS_API_CLERK_AUTHORIZED_USERS = JSON.stringify([{ clerkUserId: 'user_tom', actor: 'Tom' }]);

const { createApp } = await import('../src/app.ts');
const { prisma } = await import('../src/lib/prisma.ts');

const SEED_UUID = '6e0bd691-0000-4000-8000-000000000001';
const SEED_TITLE = 'qa-agent-override-integration-probe';

const app = createApp();

function ashAuth() {
  return { Authorization: `Bearer ${ASH_TOKEN}` };
}

function lobsterAuth() {
  return { Authorization: `Bearer ${LOBSTER_TOKEN}` };
}

function tomSessionAuth() {
  verifyTokenMock.mockResolvedValue({ sub: 'user_tom', iss: 'https://clerk.example.test' });
  return { Authorization: 'Bearer tom-clerk-session-jwt' };
}

async function resetTask() {
  await prisma.taskComment.deleteMany({ where: { taskId: SEED_UUID } });
  await prisma.taskApproval.deleteMany({ where: { taskId: SEED_UUID } });
  await prisma.task.upsert({
    where: { id: SEED_UUID },
    update: {
      status: 'doing',
      archivedAt: null,
      taskType: 'feature'
    },
    create: {
      id: SEED_UUID,
      title: SEED_TITLE,
      status: 'doing',
      priority: 'medium',
      taskType: 'feature'
    }
  });
}

beforeAll(async () => {
  await resetTask();
});

afterEach(async () => {
  await resetTask();
});

afterAll(async () => {
  await prisma.taskComment.deleteMany({ where: { taskId: SEED_UUID } });
  await prisma.taskApproval.deleteMany({ where: { taskId: SEED_UUID } });
  await prisma.task.deleteMany({ where: { id: SEED_UUID } });
  await prisma.$disconnect();
});

const REQUEST_PATH = `/api/v1/tasks/${SEED_UUID}/approvals/qa_agent/override-requests`;
function fulfillPath(requestId: string) {
  return `/api/v1/tasks/${SEED_UUID}/approvals/qa_agent/override-requests/${requestId}/fulfill`;
}

function freshPins(overrides = {}) {
  return {
    prNumber: 4242,
    headSha: 'cafebabe11112222333344445555666677778888',
    acSectionDigest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd',
    ...overrides
  };
}

describe('qa_agent human-override routes — real database (task 6e0bd691)', () => {
  it('a request persists overrideRequestId/By/At/Reason on the pending row, and is readable via GET', async () => {
    const res = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'Reviewed PR #4242 personally' });
    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('qa_agent');
    expect(res.body.data.state).toBe('pending');
    expect(res.body.data.overrideRequestedBy).toBe('Tom');
    expect(res.body.data.overrideReason).toBe('Reviewed PR #4242 personally');
    expect(res.body.data.overrideRequestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(res.body.data.qaGrantSource).toBeNull();

    const list = await authedRequest(app).get(`/api/v1/tasks/${SEED_UUID}/approvals`);
    expect(list.status).toBe(200);
    const row = list.body.data.find((a: { type: string }) => a.type === 'qa_agent');
    expect(row.overrideRequestId).toBe(res.body.data.overrideRequestId);

    const task = await authedRequest(app).get(`/api/v1/tasks/${SEED_UUID}`);
    const comments = task.body.data.comments as Array<{ text: string; author: string }>;
    expect(comments.some((c) => c.author === 'Tom' && c.text.includes('Reviewed PR #4242 personally'))).toBe(true);
  });

  it('fulfilling a current request against the real DB grants human_override with all three pins and clears the request', async () => {
    const requested = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'Reviewed personally end to end' });
    expect(requested.status).toBe(200);
    const requestId = requested.body.data.overrideRequestId as string;

    const pins = freshPins();
    const fulfilled = await request(app).post(fulfillPath(requestId)).set(lobsterAuth()).send(pins);
    expect(fulfilled.status).toBe(200);
    expect(fulfilled.body.data.state).toBe('approved');
    expect(fulfilled.body.data.owner).toBe('Tom');
    expect(fulfilled.body.data.qaGrantSource).toBe('human_override');
    expect(fulfilled.body.data.verifiedPrNumber).toBe(pins.prNumber);
    expect(fulfilled.body.data.verifiedPrHeadSha).toBe(pins.headSha);
    expect(fulfilled.body.data.verifiedAcSectionDigest).toBe(pins.acSectionDigest);
    expect(fulfilled.body.data.overrideRequestId).toBeNull();
    expect(fulfilled.body.data.overrideRequestedBy).toBeNull();
    expect(fulfilled.body.data.overrideReason).toBeNull();

    // Read back through the real row — not just the route response — to
    // prove the unique-constraint-backed compare-and-set actually committed
    // against the same (taskId, type) row the request wrote to.
    const row = await prisma.taskApproval.findUnique({
      where: { taskId_type: { taskId: SEED_UUID, type: 'qa_agent' } }
    });
    expect(row?.qaGrantSource).toBe('human_override');
    expect(row?.overrideRequestId).toBeNull();

    const task = await authedRequest(app).get(`/api/v1/tasks/${SEED_UUID}`);
    const comments = task.body.data.comments as Array<{ text: string; author: string }>;
    expect(
      comments.some((c) => c.author === 'Tom' && c.text.includes('human override') && c.text.includes(requestId))
    ).toBe(true);
  });

  it('re-fulfilling the SAME request a second time returns 409 QA_OVERRIDE_REQUEST_STALE (consumed exactly once)', async () => {
    const requested = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'Once only' });
    const requestId = requested.body.data.overrideRequestId as string;

    const first = await request(app).post(fulfillPath(requestId)).set(lobsterAuth()).send(freshPins());
    expect(first.status).toBe(200);

    const second = await request(app).post(fulfillPath(requestId)).set(lobsterAuth()).send(freshPins({ prNumber: 9999 }));
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('QA_OVERRIDE_REQUEST_STALE');

    // The second attempt must not have clobbered the first grant's pins.
    const row = await prisma.taskApproval.findUnique({
      where: { taskId_type: { taskId: SEED_UUID, type: 'qa_agent' } }
    });
    expect(row?.verifiedPrNumber).toBe(4242);
  });

  it('an attested grant racing a pending request wins against the real unique-constraint row, staling the request', async () => {
    const requested = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'Racing request' });
    expect(requested.status).toBe(200);
    const requestId = requested.body.data.overrideRequestId as string;

    // Ash's ordinary attested grant lands on the SAME (taskId, type) row.
    const attested = await request(app).post(`/api/v1/tasks/${SEED_UUID}/approvals`).set(ashAuth()).send({
      type: 'qa_agent',
      attestation: {
        prNumber: 777,
        headSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
        acSectionDigest: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        failures: [],
        verifiedAt: new Date().toISOString()
      }
    });
    expect(attested.status).toBe(200);
    expect(attested.body.data.qaGrantSource).toBe('attested');
    expect(attested.body.data.overrideRequestId).toBeNull();

    const fulfilled = await request(app).post(fulfillPath(requestId)).set(lobsterAuth()).send(freshPins());
    expect(fulfilled.status).toBe(409);
    expect(fulfilled.body.error.code).toBe('QA_OVERRIDE_REQUEST_STALE');

    const row = await prisma.taskApproval.findUnique({
      where: { taskId_type: { taskId: SEED_UUID, type: 'qa_agent' } }
    });
    expect(row?.qaGrantSource).toBe('attested');
  });

  it('a bare ordinary qa_agent POST still fails QA_EVIDENCE_GATE_BLOCKED against the real DB (no actor exception)', async () => {
    const res = await request(app).post(`/api/v1/tasks/${SEED_UUID}/approvals`).set(ashAuth()).send({ type: 'qa_agent' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');

    const row = await prisma.taskApproval.findUnique({
      where: { taskId_type: { taskId: SEED_UUID, type: 'qa_agent' } }
    });
    expect(row).toBeNull();
  });

  it('a bare ordinary qa_agent POST from Tom himself (Clerk session) also still fails QA_EVIDENCE_GATE_BLOCKED', async () => {
    // Regression for the exact risk this feature exists to avoid: Tom
    // cannot shortcut the ordinary gate just by being Tom. Only the
    // dedicated override request/fulfil path grants anything.
    const res = await request(app).post(`/api/v1/tasks/${SEED_UUID}/approvals`).set(tomSessionAuth()).send({ type: 'qa_agent' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');
  });

  it('returns 409 QA_OVERRIDE_NOT_REQUESTABLE once qa_agent is approved', async () => {
    const attested = await request(app).post(`/api/v1/tasks/${SEED_UUID}/approvals`).set(ashAuth()).send({
      type: 'qa_agent',
      attestation: {
        prNumber: 1,
        headSha: 'a'.repeat(40),
        acSectionDigest: 'b'.repeat(64),
        failures: [],
        verifiedAt: new Date().toISOString()
      }
    });
    expect(attested.status).toBe(200);

    const res = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'Too late, already approved' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QA_OVERRIDE_NOT_REQUESTABLE');
  });

  it('denies a non-Tom human and a non-lobster service credential against the real auth stack', async () => {
    const serviceRequest = await request(app).post(REQUEST_PATH).set(ashAuth()).send({ reason: 'Ash cannot request' });
    expect(serviceRequest.status).toBe(403);
    expect(serviceRequest.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');

    const requested = await request(app).post(REQUEST_PATH).set(tomSessionAuth()).send({ reason: 'for fulfil denial test' });
    const requestId = requested.body.data.overrideRequestId as string;
    const nonLobsterFulfil = await request(app).post(fulfillPath(requestId)).set(ashAuth()).send(freshPins());
    expect(nonLobsterFulfil.status).toBe(403);
    expect(nonLobsterFulfil.body.error.code).toBe('QA_OVERRIDE_FORBIDDEN');
  });
});
