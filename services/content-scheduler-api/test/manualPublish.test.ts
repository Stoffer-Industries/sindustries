// Browser manual-publish route (task 7f3ba2e1).
//
// The browser used to call the WORKER-owned `POST /content-scheduler/items/:id/publish`,
// which demands the machine `x-actor-secret` credential in production — a
// secret the browser must never hold. The design resolves that collision
// with a separate browser command that carries the SAME Clerk-or-service
// bearer as every other browser route:
//
//   POST /api/v1/content-scheduler/items/:id/manual-publish
//
// What this test pins:
//   - the browser command is gated (401 before any handler or Prisma query)
//   - the actor is the VERIFIED principal; a client-supplied `x-actor`
//     header cannot override it
//   - the worker route keeps its own secret contract and is NOT reachable
//     with a browser/service bearer alone
//   - both routes share one publish implementation
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md
// (route matrix, Risk 1, AC5)

import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const { publishItemMock } = vi.hoisted(() => ({ publishItemMock: vi.fn() }));
vi.mock('../src/routes/contentSchedulerPublishService.ts', () => ({
  publishContentSchedulerItem: publishItemMock
}));

const SERVICE_TOKEN = 'scheduler-service-token-long-enough';
const SERVICE_ACTOR = 'SchedulerServiceActor';
const CLERK_ISSUER = 'https://clerk.example.test';
const WORKER_SECRET = 'worker-actor-secret-0123456789abcdef';

const ORIGINAL_CREDENTIALS =
  process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS;
const ORIGINAL_JWT_KEY = process.env.CLERK_JWT_KEY;
const ORIGINAL_ISSUER = process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER;
const ORIGINAL_PARTIES =
  process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES;
const ORIGINAL_USERS = process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS;
const ORIGINAL_ACTOR_SECRET = process.env.X_ACTOR_SECRET;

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
// The worker route's machine secret is CONFIGURED in this test, so the
// browser command can be proven not to reach the worker route.
process.env.X_ACTOR_SECRET = WORKER_SECRET;

const ITEM_ID = '11111111-2222-3333-4444-555555555555';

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

describe('browser manual-publish route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.contentSchedulerItem.findUnique.mockResolvedValue({ kind: 'scheduled' });
    prismaMock.contentSchedulerItem.update.mockResolvedValue({});
    publishItemMock.mockResolvedValue({
      ok: true,
      code: 'OK',
      item: {
        id: ITEM_ID,
        status: 'published',
        publishedUrl: 'https://x.com/rowan/1',
        autoPostJobId: null,
        autoPostScheduleVersion: 3
      },
      publishedUrl: 'https://x.com/rowan/1',
      publishedAt: new Date('2026-12-16T03:00:00Z')
    });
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
    restore('X_ACTOR_SECRET', ORIGINAL_ACTOR_SECRET);
  });

  it('answers 401 AUTH_REQUIRED without a credential and never publishes', async () => {
    const res = await request(createApp()).post(
      `/api/v1/content-scheduler/items/${ITEM_ID}/manual-publish`
    );

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    // AC6: the gate runs before the handler and before Prisma.
    expect(prismaMock.contentSchedulerItem.findUnique).not.toHaveBeenCalled();
    expect(publishItemMock).not.toHaveBeenCalled();
  });

  it('publishes with the service bearer and reports the verified actor', async () => {
    const res = await request(createApp())
      .post(`/api/v1/content-scheduler/items/${ITEM_ID}/manual-publish`)
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(ITEM_ID);
    expect(res.body.actor).toBe(SERVICE_ACTOR);
    // The domain publish service is the shared manual publish path.
    expect(publishItemMock).toHaveBeenCalledWith(ITEM_ID, 'manual');
  });

  it('ignores a client-supplied x-actor header: the verified principal wins', async () => {
    const res = await request(createApp())
      .post(`/api/v1/content-scheduler/items/${ITEM_ID}/manual-publish`)
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .set('x-actor', 'Mallory');

    expect(res.status).toBe(200);
    expect(res.body.actor).toBe(SERVICE_ACTOR);
    expect(res.body.actor).not.toBe('Mallory');
  });

  it('rejects a Clerk bearer that is not allowlisted with 403 AUTH_FORBIDDEN', async () => {
    verifyTokenMock.mockResolvedValue({
      data: { sub: 'user_someone_else', iss: CLERK_ISSUER },
      errors: undefined
    });

    const res = await request(createApp())
      .post(`/api/v1/content-scheduler/items/${ITEM_ID}/manual-publish`)
      .set('Authorization', 'Bearer clerk-token');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    expect(publishItemMock).not.toHaveBeenCalled();
  });

  it('keeps the worker route behind its own machine secret', async () => {
    // A browser/service bearer alone must NOT drive the worker route.
    const withoutSecret = await request(createApp())
      .post(`/api/v1/content-scheduler/items/${ITEM_ID}/publish`)
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`);

    expect(withoutSecret.status).toBe(401);
    expect(withoutSecret.body.error.code).toBe('UNAUTHORIZED');
    expect(publishItemMock).not.toHaveBeenCalled();

    // The worker contract itself is unchanged.
    const withSecret = await request(createApp())
      .post(`/api/v1/content-scheduler/items/${ITEM_ID}/publish`)
      .set('x-actor-secret', WORKER_SECRET);

    expect(withSecret.status).toBe(200);
    expect(publishItemMock).toHaveBeenCalledWith(ITEM_ID, 'manual');
  });
});
