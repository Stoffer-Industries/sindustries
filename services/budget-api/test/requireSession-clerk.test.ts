import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Contract test for the Clerk leg of the budget-api session middleware.
 *
 * The Clerk path was merged in fcbcf79e (PR #1117, "feat(budget): use cloud
 * API with Clerk sign-in") without an automated test: the review on
 * 2026-11-24 recorded "there is no test over the new Clerk path" as a
 * non-blocking finding and no test was added with the fix. This file is the
 * missing coverage for task 7e70591b AC2:
 *
 *   - Clerk token validation (verifyToken -> claims.sub)
 *   - verified-email identity linking (link only on a VERIFIED primary email)
 *   - migration (an existing budget account gains clerkUserId)
 *   - legacy-session compatibility (a local DB session token still works and
 *     is still checked BEFORE the Clerk path)
 *
 * The live production behaviour of the same code path is recorded in the task
 * comment for 2026-12-06T14:33Z (real Clerk session JWT -> GET /api/v1/me
 * 200); this file locks that behaviour into CI.
 */

const mocks = vi.hoisted(() => {
  // requireSession.ts reads CLERK_SECRET_KEY at module load time, so the env
  // var has to be in place before the app module graph is imported. vi.hoisted
  // runs before the imports.
  const originalClerkSecretKey = process.env.CLERK_SECRET_KEY;
  process.env.CLERK_SECRET_KEY = 'sk_test_budget_api_require_session';
  return {
    originalClerkSecretKey,
    prisma: {
      session: { findUnique: vi.fn() },
      user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
      linkedCard: { findMany: vi.fn(), findUnique: vi.fn() },
      akahuConnection: { upsert: vi.fn() }
    },
    verifyToken: vi.fn(),
    getUser: vi.fn()
  };
});

vi.mock('../src/lib/prisma.ts', () => ({ prisma: mocks.prisma }));
vi.mock('@clerk/backend', () => ({
  createClerkClient: vi.fn(() => ({ users: { getUser: mocks.getUser } })),
  verifyToken: mocks.verifyToken
}));

import { createApp } from '../src/app';
import { hashSessionToken } from '../src/auth/session';

const CLERK_SUB = 'user_2abcClerkSubject';
const CLERK_TOKEN = 'clerk-session-jwt';
const LEGACY_TOKEN = 'legacy-session-token';

const VERIFIED_CLERK_USER = {
  primaryEmailAddress: {
    emailAddress: 'budget-user@example.com',
    verification: { status: 'verified' }
  }
};

const UNVERIFIED_CLERK_USER = {
  primaryEmailAddress: {
    emailAddress: 'budget-user@example.com',
    verification: { status: 'unverified' }
  }
};

const state = {
  linkedUser: null as any,
  userByEmail: null as any,
  resolvedUser: null as any
};

describe('requireSession - Clerk session path (task 7e70591b AC2)', () => {
  afterAll(() => {
    // requireSession.ts captures CLERK_SECRET_KEY at module load. Restore the
    // environment so a later test file in the same worker does not inherit a
    // Clerk secret and start calling the real Clerk API with a test token.
    if (mocks.originalClerkSecretKey === undefined) {
      delete process.env.CLERK_SECRET_KEY;
    } else {
      process.env.CLERK_SECRET_KEY = mocks.originalClerkSecretKey;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.linkedUser = null;
    state.userByEmail = null;
    state.resolvedUser = null;

    mocks.prisma.linkedCard.findMany.mockResolvedValue([]);

    // Legacy local-DB session: matched by token hash on the Bearer token.
    mocks.prisma.session.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.tokenHash === hashSessionToken(LEGACY_TOKEN)) {
        return { id: 'session_legacy', userId: 'user_legacy' };
      }
      if (args?.where?.id === 'session_legacy') {
        return {
          id: 'session_legacy',
          userId: 'user_legacy',
          user: { id: 'user_legacy', email: 'legacy@example.com' }
        };
      }
      return null;
    });

    mocks.prisma.user.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.clerkUserId) return state.linkedUser;
      if (args?.where?.email) return state.userByEmail;
      if (args?.where?.id) return state.resolvedUser;
      return null;
    });

    mocks.prisma.user.update.mockImplementation(async (args: any) => {
      state.resolvedUser = {
        id: args.where.id,
        email: args.data.email,
        clerkUserId: args.data.clerkUserId
      };
      return state.resolvedUser;
    });

    mocks.prisma.user.create.mockImplementation(async (args: any) => {
      state.resolvedUser = {
        id: 'user_created',
        email: args.data.email,
        clerkUserId: args.data.clerkUserId
      };
      return state.resolvedUser;
    });

    mocks.verifyToken.mockResolvedValue({ sub: CLERK_SUB });
    mocks.getUser.mockResolvedValue(VERIFIED_CLERK_USER);
  });

  it('accepts a legacy local-DB session token without calling Clerk', async () => {
    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${LEGACY_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: 'user_legacy', email: 'legacy@example.com' });
    // The legacy DB session is checked FIRST and short-circuits the Clerk path.
    expect(mocks.verifyToken).not.toHaveBeenCalled();
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it('accepts a verified Clerk token for an already-linked budget user', async () => {
    state.linkedUser = { id: 'user_linked', email: 'budget-user@example.com' };
    state.resolvedUser = state.linkedUser;

    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${CLERK_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: 'user_linked', email: 'budget-user@example.com' });
    expect(mocks.verifyToken).toHaveBeenCalledWith(CLERK_TOKEN, {
      secretKey: expect.any(String)
    });
    // Hot path: an already-linked principal must not cost a Clerk API call.
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it('links and migrates an existing budget account by verified primary email', async () => {
    state.userByEmail = { id: 'user_by_email', email: 'budget-user@example.com' };

    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${CLERK_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: 'user_by_email', email: 'budget-user@example.com' });
    expect(mocks.getUser).toHaveBeenCalledWith(CLERK_SUB);
    // Migration: the pre-Clerk account gains the Clerk identity.
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user_by_email' },
      data: { clerkUserId: CLERK_SUB, email: 'budget-user@example.com' }
    });
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
  });

  it('creates a budget account for a verified email that is not linked yet', async () => {
    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${CLERK_TOKEN}`);

    expect(res.status).toBe(200);
    expect(mocks.prisma.user.create).toHaveBeenCalledWith({
      data: { clerkUserId: CLERK_SUB, email: 'budget-user@example.com' }
    });
  });

  it('rejects an unverified primary email and links nothing', async () => {
    mocks.getUser.mockResolvedValue(UNVERIFIED_CLERK_USER);

    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${CLERK_TOKEN}`);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it('rejects a token that Clerk does not verify', async () => {
    mocks.verifyToken.mockRejectedValue(new Error('invalid session token'));

    const res = await request(createApp())
      .get('/api/v1/me')
      .set('Authorization', 'Bearer not-a-real-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
  });
});
