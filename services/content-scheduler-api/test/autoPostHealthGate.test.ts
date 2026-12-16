// Auto-post health: anonymous liveness vs authenticated diagnostics
// (task 7f3ba2e1 — Quinn review finding 1 on PR #1241).
//
// `GET /api/v1/content-scheduler/auto-post/health` has to answer an
// UNAUTHENTICATED probe with a 2xx: the stable-hostname verification harness
// fetches that exact path with no Authorization header and requires 2xx
// (AC5; `docs/cloud/production-blockers.md` lists the URL as a staging
// requirement, and `tests/cloud/scripts/stable-hostname-verification.mjs`
// probes it through `HEALTH_PATHS_BY_SURFACE`). The whole-prefix browser
// gate would answer 401 there, so the route is mounted above the gate.
//
// The anonymous answer must still be liveness-only — no queue state, no
// overdue item ids, no Prisma query, no Redis ping — because AC1 says an
// unauthenticated visitor cannot view browser-facing scheduler data.
//
// An authenticated caller (the scheduler service bearer, or an allowlisted
// Clerk subject) keeps the full diagnostic payload the staging workflow
// asserts on (`data.adapter`, `data.redis`). A credential that is presented
// but rejected still fails closed (AC6): it is an authentication failure, not
// an anonymous request.
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md

import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const SERVICE_TOKEN = 'scheduler-service-token-long-enough';
const CLERK_ISSUER = 'https://clerk.example.test';
const HEALTH_PATH = '/api/v1/content-scheduler/auto-post/health';

const ORIGINAL_CREDENTIALS =
  process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS;
const ORIGINAL_JWT_KEY = process.env.CLERK_JWT_KEY;
const ORIGINAL_ISSUER = process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER;
const ORIGINAL_PARTIES =
  process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES;
const ORIGINAL_USERS = process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS;

process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: SERVICE_TOKEN, actor: 'SchedulerServiceActor', approvalTypes: [] }
]);
process.env.CLERK_JWT_KEY = 'test-public-key';
process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER = CLERK_ISSUER;
process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES =
  'https://mission-control.example.test';
process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS = JSON.stringify([
  { clerkUserId: 'user_tom', actor: 'Tom' }
]);

const prismaMock: any = {
  contentSchedulerItem: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn()
  },
  $queryRaw: vi.fn(),
  $transaction: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');

describe('auto-post health: liveness vs diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.contentSchedulerItem.findMany.mockResolvedValue([]);
    prismaMock.contentSchedulerItem.count.mockResolvedValue(0);
    verifyTokenMock.mockResolvedValue({
      data: undefined,
      errors: [new Error('invalid')]
    });
  });

  afterAll(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore(
      'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS',
      ORIGINAL_CREDENTIALS
    );
    restore('CLERK_JWT_KEY', ORIGINAL_JWT_KEY);
    restore('CONTENT_SCHEDULER_API_CLERK_ISSUER', ORIGINAL_ISSUER);
    restore(
      'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
      ORIGINAL_PARTIES
    );
    restore(
      'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
      ORIGINAL_USERS
    );
  });

  it('answers the unauthenticated hostname probe with 200 (AC5)', async () => {
    const res = await request(createApp()).get(HEALTH_PATH);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.scope).toBe('liveness');
  });

  it('leaks no scheduler data to the anonymous probe (AC1)', async () => {
    const res = await request(createApp()).get(HEALTH_PATH);

    expect(res.status).toBe(200);
    expect(res.body.data.queue).toBeUndefined();
    expect(res.body.data.overdue).toBeUndefined();
    expect(res.body.data.recommended).toBeUndefined();
    expect(res.body.data.redis).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('itemIds');
    // No database read on the anonymous path: a publicly reachable route
    // must not be able to drive the scheduler table.
    expect(prismaMock.contentSchedulerItem.findMany).not.toHaveBeenCalled();
    expect(prismaMock.contentSchedulerItem.count).not.toHaveBeenCalled();
  });

  it('serves the full diagnostic payload to the scheduler service bearer', async () => {
    const res = await request(createApp())
      .get(HEALTH_PATH)
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.data.scope).toBe('full');
    expect(res.body.data.adapter).toBe('in-process');
    expect(res.body.data.overdue).toBeDefined();
    expect(prismaMock.contentSchedulerItem.findMany).toHaveBeenCalled();
  });

  it('serves the full diagnostic payload to an allowlisted Clerk subject', async () => {
    verifyTokenMock.mockResolvedValue({
      data: { sub: 'user_tom', iss: CLERK_ISSUER },
      errors: undefined
    });

    const res = await request(createApp())
      .get(HEALTH_PATH)
      .set('Authorization', 'Bearer clerk-session-jwt');

    expect(res.status).toBe(200);
    expect(res.body.data.scope).toBe('full');
  });

  it('fails closed on a rejected bearer instead of degrading to liveness (AC6)', async () => {
    const res = await request(createApp())
      .get(HEALTH_PATH)
      .set('Authorization', 'Bearer garbage-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(res.body.data).toBeUndefined();
  });

  it('fails closed on a Clerk subject outside the allowlist (AC3)', async () => {
    verifyTokenMock.mockResolvedValue({
      data: { sub: 'user_stranger', iss: CLERK_ISSUER },
      errors: undefined
    });

    const res = await request(createApp())
      .get(HEALTH_PATH)
      .set('Authorization', 'Bearer clerk-session-jwt');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    expect(res.body.data).toBeUndefined();
  });

  it('keeps every other auto-post route behind the browser gate', async () => {
    const res = await request(createApp()).get(
      '/api/v1/content-scheduler/auto-post/items'
    );

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(prismaMock.contentSchedulerItem.findMany).not.toHaveBeenCalled();
  });
});
