// Browser-facing Content Scheduler gate (task 7f3ba2e1).
//
// The scheduler data surface is no longer public: an unauthenticated
// visitor must not be able to VIEW or MUTATE browser-facing scheduler data
// (AC1), and a verified-but-unauthorized Clerk subject must get a clear
// not-authorized state with no data (AC3). The gate must fail BEFORE any
// route handler or Prisma query runs (AC6), and it must not disturb the
// machine callers: the scheduler service bearer keeps working exactly as
// before (AC5).
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md

import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const SERVICE_TOKEN = 'scheduler-service-token-long-enough';
const SERVICE_ACTOR = 'SchedulerServiceActor';
const CLERK_ISSUER = 'https://clerk.example.test';

const ORIGINAL_CREDENTIALS =
  process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS;
const ORIGINAL_JWT_KEY = process.env.CLERK_JWT_KEY;
const ORIGINAL_ISSUER = process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER;
const ORIGINAL_PARTIES =
  process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES;
const ORIGINAL_USERS = process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS;

process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: SERVICE_TOKEN, actor: SERVICE_ACTOR, approvalTypes: [] }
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

const READ_ROUTES = [
  '/api/v1/content-scheduler/items',
  '/api/v1/content-scheduler/today-status',
  '/api/v1/content-scheduler/auto-post/items'
];

describe('Content Scheduler browser gate', () => {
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
    restore('CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS', ORIGINAL_CREDENTIALS);
    restore('CLERK_JWT_KEY', ORIGINAL_JWT_KEY);
    restore('CONTENT_SCHEDULER_API_CLERK_ISSUER', ORIGINAL_ISSUER);
    restore('CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES', ORIGINAL_PARTIES);
    restore('CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS', ORIGINAL_USERS);
  });

  it.each(READ_ROUTES)(
    'answers 401 AUTH_REQUIRED without a credential on %s',
    async (route) => {
      const res = await request(createApp()).get(route);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_REQUIRED');
      // AC6: no data read happens before authorization succeeds.
      expect(prismaMock.contentSchedulerItem.findMany).not.toHaveBeenCalled();
    }
  );

  it.each(READ_ROUTES)(
    'answers 401 AUTH_REQUIRED for a rejected bearer on %s',
    async (route) => {
      const res = await request(createApp())
        .get(route)
        .set('Authorization', 'Bearer garbage-token');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_REQUIRED');
      expect(prismaMock.contentSchedulerItem.findMany).not.toHaveBeenCalled();
    }
  );

  it('answers 403 AUTH_FORBIDDEN for a verified Clerk subject outside the allowlist', async () => {
    verifyTokenMock.mockResolvedValue({
      data: { sub: 'user_stranger', iss: CLERK_ISSUER },
      errors: undefined
    });

    const res = await request(createApp())
      .get('/api/v1/content-scheduler/items')
      .set('Authorization', 'Bearer clerk-session-jwt');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    expect(prismaMock.contentSchedulerItem.findMany).not.toHaveBeenCalled();
    // No content or actor data leaks on the refusal path.
    expect(JSON.stringify(res.body)).not.toContain('items');
  });

  it('lets an allowlisted Clerk subject read the scheduler surface', async () => {
    verifyTokenMock.mockResolvedValue({
      data: { sub: 'user_tom', iss: CLERK_ISSUER },
      errors: undefined
    });

    const res = await request(createApp())
      .get('/api/v1/content-scheduler/items')
      .set('Authorization', 'Bearer clerk-session-jwt');

    expect(res.status).toBe(200);
    expect(prismaMock.contentSchedulerItem.findMany).toHaveBeenCalled();
  });

  it('keeps the scheduler service bearer working unchanged (AC5)', async () => {
    const res = await request(createApp())
      .get('/api/v1/content-scheduler/items')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`);

    expect(res.status).toBe(200);
    expect(prismaMock.contentSchedulerItem.findMany).toHaveBeenCalled();
  });

  it('keeps the public liveness probe public', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(200);
  });
});
