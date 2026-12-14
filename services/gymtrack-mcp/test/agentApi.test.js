// services/gymtrack-mcp/test/agentApi.test.js
//
// Contract tests for the Fly-hosted GymTrack agent-data endpoints
// (task 6f49fd94, AC1/AC3/AC4). The agent data module is mocked so these
// tests exercise routing, OAuth scope enforcement, error mapping, and rate
// limiting without touching Supabase.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { sha256Hex } from '../src/crypto.js';

const createPlannedWorkout = vi.fn();
const fetchWorkoutHistory = vi.fn();
const fetchExerciseProgression = vi.fn();
const validatePlannedWorkoutBody = vi.fn(() => null);
const parseHistoryLimit = vi.fn((value) => (value == null ? 10 : Number(value)));
const parseProgressionLimit = vi.fn((value) => (value == null ? 20 : Number(value)));
const normalizeExerciseName = vi.fn((value) => (typeof value === 'string' ? value.trim() : null));
const exerciseNameErrorMessage = vi.fn(() => 'exerciseName is required.');

vi.mock('../../../apps/gymtrack/server/agentData.js', () => ({
  createPlannedWorkout: (...args) => createPlannedWorkout(...args),
  fetchWorkoutHistory: (...args) => fetchWorkoutHistory(...args),
  fetchExerciseProgression: (...args) => fetchExerciseProgression(...args),
  validatePlannedWorkoutBody: (...args) => validatePlannedWorkoutBody(...args),
  parseHistoryLimit: (...args) => parseHistoryLimit(...args),
  parseProgressionLimit: (...args) => parseProgressionLimit(...args),
  normalizeExerciseName: (...args) => normalizeExerciseName(...args),
  exerciseNameErrorMessage: (...args) => exerciseNameErrorMessage(...args)
}));

const { createApp } = await import('../src/app.js');

const ACCESS_TOKEN = 'agent-access-token';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';

class FakeRepo {
  constructor({ scope = 'history:read workouts:write progression:read' } = {}) {
    this.consents = [
      {
        id: 'consent-1',
        user_id: 'user-1',
        clerk_user_id: 'user_1clerkSubject',
        client_id: 'openclaw',
        scope,
        revoked_at: null
      }
    ];
    this.tokens = [
      {
        id: 'token-1',
        consent_id: 'consent-1',
        user_id: 'user-1',
        clerk_user_id: 'user_1clerkSubject',
        client_id: 'openclaw',
        scope,
        access_token_hash: sha256Hex(ACCESS_TOKEN),
        access_token_expires_at: EXPIRES_AT,
        revoked_at: null
      }
    ];
  }

  async findTokenByAccessHash(hash) {
    return this.tokens.find((token) => token.access_token_hash === hash) ?? null;
  }

  async getConsent(consentId) {
    return this.consents.find((consent) => consent.id === consentId) ?? null;
  }

  async touchTokenUsage() {
    return undefined;
  }
}

function makeApp(overrides = {}) {
  const repo = overrides.repo ?? new FakeRepo();
  const now = overrides.now ?? (() => new Date('2026-12-10T00:00:00.000Z'));
  const app = createApp({
    repo,
    gymtrackClient: { marker: 'supabase-admin-client' },
    now,
    env: {
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
    },
    config: {
      issuer: 'https://mcp.example',
      appUrl: 'https://gymtrack.example',
      webOrigin: 'https://gymtrack.example',
      port: 8787,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 60 * 60 * 24 * 90,
      authorizationCodeTtlSeconds: 600,
      agentRateLimitMax: 5,
      agentRateLimitWindowMs: 60_000,
      agentIdentityRateLimitMax: 3
    }
  });
  return { app, repo };
}

function authed(app, token = ACCESS_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

describe('gymtrack agent API on Fly', () => {
  it('rejects an unauthenticated history request with 401 invalid_token', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/api/agent/history');
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid_token' });
  });

  it('serves workout history for an authorised token', async () => {
    fetchWorkoutHistory.mockResolvedValueOnce({ workouts: [{ id: 'workout-1' }] });
    const { app } = makeApp();
    const response = await request(app).get('/api/agent/history?limit=5').set(authed(app));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ workouts: [{ id: 'workout-1' }] });
    expect(fetchWorkoutHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', limit: 5 })
    );
  });

  it('answers 401 when the token lacks the route scope', async () => {
    const { app } = makeApp({ repo: new FakeRepo({ scope: 'history:read' }) });
    const response = await request(app)
      .post('/api/agent/planned-workouts')
      .set(authed(app))
      .send({ scheduledFor: '2026-12-10', title: 'Legs', exercises: [] });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid_token' });
    expect(createPlannedWorkout).not.toHaveBeenCalled();
  });

  it('creates a planned workout for an authorised token', async () => {
    createPlannedWorkout.mockResolvedValueOnce({ plannedWorkoutId: 'planned-1', setCount: 2 });
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/agent/planned-workouts')
      .set(authed(app))
      .send({ scheduledFor: '2026-12-10', title: 'Legs', exercises: [] });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ plannedWorkoutId: 'planned-1', setCount: 2 });
    expect(createPlannedWorkout).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'user-1',
        clerkUserId: 'user_1clerkSubject',
        consentId: 'consent-1'
      })
    );
  });

  it('answers 409 when the resolved identity carries no Clerk subject', async () => {
    const repo = new FakeRepo();
    repo.consents[0].clerk_user_id = null;
    repo.tokens[0].clerk_user_id = null;
    const { app } = makeApp({ repo });
    const callsBefore = createPlannedWorkout.mock.calls.length;
    const response = await request(app)
      .post('/api/agent/planned-workouts')
      .set(authed(app))
      .send({ scheduledFor: '2026-12-10', title: 'Legs', exercises: [] });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('identity_not_linked');
    expect(createPlannedWorkout.mock.calls.length).toBe(callsBefore);
  });

  it('serves exercise progression for an authorised token', async () => {
    fetchExerciseProgression.mockResolvedValueOnce({ exerciseName: 'Bench Press', sets: [] });
    const { app } = makeApp();
    const response = await request(app)
      .get('/api/agent/exercises/Bench%20Press/progression')
      .set(authed(app));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ exerciseName: 'Bench Press', sets: [] });
    expect(fetchExerciseProgression).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', exerciseName: 'Bench Press' })
    );
  });

  it('answers 405 for a method the route does not support', async () => {
    const { app } = makeApp();
    const response = await request(app).post('/api/agent/history').set(authed(app)).send({});
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('GET');
    expect(response.body).toEqual({ error: 'method_not_allowed' });
  });

  it('answers 429 once the per-identity limit is exceeded', async () => {
    fetchWorkoutHistory.mockResolvedValue({ workouts: [] });
    const { app } = makeApp();
    // agentIdentityRateLimitMax is 3 in this app.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ok = await request(app).get('/api/agent/history').set(authed(app));
      expect(ok.status).toBe(200);
    }
    const limited = await request(app).get('/api/agent/history').set(authed(app));
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      error: 'rate_limited',
      message: 'Too many requests; try again later'
    });
    expect(limited.headers['retry-after']).toBeDefined();
  });
});

// Ported from the Vercel handler suites that this change removes
// (apps/gymtrack/src/lib/{history,plannedWorkouts,progression}Handler.test.js).
// Those suites exercised the same status codes and JSON shapes against the
// serverless wrappers; the wrappers are gone, so the contract now lives here,
// against the Fly service that answers the routes.
describe('gymtrack agent API error mapping (ported from the Vercel handler suites)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('answers 500 when identity resolution throws', async () => {
    class ThrowingRepo extends FakeRepo {
      async findTokenByAccessHash() {
        throw new Error('token store offline');
      }
    }
    const { app } = makeApp({ repo: new ThrowingRepo() });
    const response = await request(app).get('/api/agent/history').set(authed(app));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'server_error', message: 'token store offline' });
  });

  it('answers 400 when the history limit is out of range', async () => {
    parseHistoryLimit.mockReturnValueOnce('limit must be between 1 and 50');
    const { app } = makeApp();
    const response = await request(app).get('/api/agent/history?limit=999').set(authed(app));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'invalid_request',
      message: 'limit must be between 1 and 50'
    });
    expect(fetchWorkoutHistory).not.toHaveBeenCalled();
  });

  it('answers 500 when the history query fails', async () => {
    fetchWorkoutHistory.mockRejectedValueOnce(new Error('history lookup failed'));
    const { app } = makeApp();
    const response = await request(app).get('/api/agent/history').set(authed(app));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'server_error', message: 'history lookup failed' });
  });

  it('answers 400 when the planned-workout body is malformed', async () => {
    validatePlannedWorkoutBody.mockReturnValueOnce('scheduledFor must be YYYY-MM-DD');
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/agent/planned-workouts')
      .set(authed(app))
      .send({ scheduledFor: 'nope', title: 'Legs', exercises: [] });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'invalid_request',
      message: 'scheduledFor must be YYYY-MM-DD'
    });
    expect(createPlannedWorkout).not.toHaveBeenCalled();
  });

  it('answers 500 when the planned-workout insert fails', async () => {
    createPlannedWorkout.mockRejectedValueOnce(new Error('insert failed'));
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/agent/planned-workouts')
      .set(authed(app))
      .send({ scheduledFor: '2026-12-10', title: 'Legs', exercises: [] });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'server_error', message: 'insert failed' });
  });

  it('answers 400 when the exercise name is missing', async () => {
    normalizeExerciseName.mockReturnValueOnce(null);
    exerciseNameErrorMessage.mockReturnValueOnce('exerciseName is required.');
    const { app } = makeApp();
    const response = await request(app)
      .get('/api/agent/exercises/%20/progression')
      .set(authed(app));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request', message: 'exerciseName is required.' });
    expect(fetchExerciseProgression).not.toHaveBeenCalled();
  });

  it('answers 500 when the progression query fails', async () => {
    fetchExerciseProgression.mockRejectedValueOnce(new Error('progression lookup failed'));
    const { app } = makeApp();
    const response = await request(app)
      .get('/api/agent/exercises/Bench%20Press/progression')
      .set(authed(app));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'server_error',
      message: 'progression lookup failed'
    });
  });
});
