// Browser CORS contract for the Content Scheduler (task 7f3ba2e1, slice 3).
//
// The browser surface authenticates with `Authorization: Bearer <Clerk JWT>`
// and nothing else. `x-actor-secret` is a MACHINE credential — the Fly
// headless worker and the CTO Craft import pipeline own it, and the browser
// must never hold it. Listing it on the browser's allowed-header list
// widened the CORS contract past what the browser surface actually serves
// (Quinn's non-blocking review note on PR #1241), so it is now absent.
//
// `x-actor` stays on purpose: the Mission Control client still sends it as
// an audit signal, and the server ignores it in favour of the verified
// principal, so it can never decide who the caller is.
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md

import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { verifyTokenMock } = vi.hoisted(() => ({ verifyTokenMock: vi.fn() }));
vi.mock('@clerk/backend', () => ({ verifyToken: verifyTokenMock }));

const SERVICE_TOKEN = 'scheduler-service-token-long-enough';
const BROWSER_ORIGIN = 'https://mission-control.example.test';

const ORIGINAL_CREDENTIALS =
  process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS;
const ORIGINAL_JWT_KEY = process.env.CLERK_JWT_KEY;
const ORIGINAL_ISSUER = process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER;
const ORIGINAL_PARTIES =
  process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES;
const ORIGINAL_USERS = process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS;
const ORIGINAL_ORIGINS = process.env.CORS_ALLOWED_ORIGINS;

process.env.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: SERVICE_TOKEN, actor: 'SchedulerServiceActor', approvalTypes: [] }
]);
process.env.CLERK_JWT_KEY = 'test-public-key';
process.env.CONTENT_SCHEDULER_API_CLERK_ISSUER = 'https://clerk.example.test';
process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES = BROWSER_ORIGIN;
process.env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS = JSON.stringify([
  { clerkUserId: 'user_tom', actor: 'Tom' }
]);
process.env.CORS_ALLOWED_ORIGINS = BROWSER_ORIGIN;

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
const app = createApp();

describe('browser CORS allowed headers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.contentSchedulerItem.findMany.mockResolvedValue([]);
    prismaMock.contentSchedulerItem.count.mockResolvedValue(0);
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
    restore('CORS_ALLOWED_ORIGINS', ORIGINAL_ORIGINS);
  });

  it('allows the browser to send Authorization and Content-Type', async () => {
    const res = await request(app)
      .options('/api/v1/content-scheduler/items')
      .set('Origin', BROWSER_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(BROWSER_ORIGIN);
    const allowed = String(res.headers['access-control-allow-headers']);
    expect(allowed).toMatch(/authorization/i);
    expect(allowed).toMatch(/content-type/i);
  });

  it('does NOT allow the machine x-actor-secret header on the browser surface', async () => {
    const res = await request(app)
      .options('/api/v1/content-scheduler/items')
      .set('Origin', BROWSER_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization');

    const allowed = String(res.headers['access-control-allow-headers']);
    expect(allowed).not.toMatch(/x-actor-secret/i);
  });

  it('answers no CORS headers to an origin that is not on the allow-list', async () => {
    const res = await request(app)
      .options('/api/v1/content-scheduler/items')
      .set('Origin', 'https://evil.example.test')
      .set('Access-Control-Request-Method', 'GET');

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
