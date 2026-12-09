// services/gymtrack-mcp/test/agentApi.test.js
//
// Contract tests for the Fly-hosted GymTrack agent-data endpoints
// (task 6f49fd94, AC1/AC3/AC4). The agent data module is mocked so these
// tests exercise routing, OAuth scope enforcement, error mapping, and rate
// limiting without touching Supabase.

import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { sha256Hex } from '../src/crypto.js';

const createPlannedWorkout = vi.fn();
const fetchWorkoutHistory = vi.fn();
const fetchExerciseProgression = vi.fn();

vi.mock('../../../apps/gymtrack/server/agentData.js', () => ({
  createPlannedWorkout: (...args) => createPlannedWorkout(...args),
  fetchWorkoutHistory: (...args) => fetchWorkoutHistory(...args),
  fetchExerciseProgression: (...args) => fetchExerciseProgression(...args),
  validatePlannedWorkoutBody: () => null,
  parseHistoryLimit: (value) => (value == null ? 10 : Number(value)),
  parseProgressionLimit: (value) => (value == null ? 20 : Number(value)),
  normalizeExerciseName: (value) => (typeof value === 'string' ? value.trim() : null),
  exerciseNameErrorMessage: () => 'exerciseName is required.'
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
  it('rejects an unauthenticated history request with the legacy 401 shape', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/api/agent/history');
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid_api_key' });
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
    expect(response.body).toEqual({ error: 'invalid_api_key' });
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
      expect.objectContaining({ userId: 'user-1', consentId: 'consent-1' })
    );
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
