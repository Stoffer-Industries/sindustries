import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { pkceChallengeForVerifier, sha256Hex } from '../src/crypto.js';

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
const { createSupabaseRepo } = await import('../src/repo.js');
const { resolveSupabaseProject } = await import('../src/supabase.js');

class FakeRepo {
  constructor() {
    this.clients = [
      {
        client_id: 'claude-desktop',
        client_name: 'Claude Desktop',
        redirect_uris: ['https://claude.example/callback']
      },
      {
        client_id: 'openclaw',
        client_name: 'OpenClaw',
        redirect_uris: ['http://127.0.0.1:8789/callback']
      }
    ];
    this.users = new Map([
      ['supabase-user-token', { id: 'user-1', email: 'rowan@example.com' }],
      ['token-without-profile', { id: 'user-2', email: 'legacy@example.com' }]
    ]);
    // The caller's GymTrack profile row, resolved by a user-scoped read.
    this.profiles = new Map([
      ['supabase-user-token', { userId: 'user-1', clerkUserId: 'user_2clerkSubject' }]
    ]);
    this.consents = [];
    this.codes = [];
    this.tokens = [];
  }

  async getOAuthClient(clientId) {
    return this.clients.find((client) => client.client_id === clientId) ?? null;
  }

  async createDynamicOAuthClient(record) {
    const row = {
      client_id: record.clientId,
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      registration_type: 'dynamic',
      registered_at: record.registeredAt.toISOString(),
      client_uri: record.clientUri ?? null,
      logo_uri: record.logoUri ?? null,
      contacts: record.contacts ?? null,
      policy_uri: record.policyUri ?? null,
      tos_uri: record.tosUri ?? null,
      software_id: record.softwareId ?? null,
      software_version: record.softwareVersion ?? null
    };
    this.clients.push(row);
    return structuredClone(row);
  }

  async getConsent(consentId) {
    return this.consents.find((consent) => consent.id === consentId) ?? null;
  }

  async upsertConsent({ userId, clerkUserId, clientId, scope, grantedAt }) {
    let consent = this.consents.find(
      (row) => row.user_id === userId && row.client_id === clientId && row.revoked_at == null
    );
    if (!consent) {
      consent = {
        id: `consent-${this.consents.length + 1}`,
        user_id: userId,
        clerk_user_id: clerkUserId ?? null,
        client_id: clientId,
        scope,
        granted_at: grantedAt.toISOString(),
        revoked_at: null,
        last_used_at: null
      };
      this.consents.push(consent);
    } else {
      consent.scope = scope;
      consent.granted_at = grantedAt.toISOString();
      // A consent written before the Clerk repair is repaired on the next consent.
      if (!consent.clerk_user_id && clerkUserId) consent.clerk_user_id = clerkUserId;
    }
    return structuredClone(consent);
  }

  async resolveCallerProfile(accessToken) {
    return this.profiles.get(accessToken) ?? null;
  }

  async createAuthorizationCode(record) {
    const row = {
      id: `code-${this.codes.length + 1}`,
      consent_id: record.consentId,
      user_id: record.userId,
      clerk_user_id: record.clerkUserId ?? null,
      client_id: record.clientId,
      code_hash: record.codeHash,
      redirect_uri: record.redirectUri,
      scope: record.scope,
      code_challenge: record.codeChallenge,
      code_challenge_method: record.codeChallengeMethod,
      expires_at: record.expiresAt.toISOString(),
      consumed_at: null,
      revoked_at: null
    };
    this.codes.push(row);
    return structuredClone(row);
  }

  async consumeAuthorizationCode({ codeHash, clientId, redirectUri, consumedAt }) {
    const row = this.codes.find(
      (item) => item.code_hash === codeHash && item.client_id === clientId && item.redirect_uri === redirectUri
    );
    if (!row) return null;
    if (
      row.consumed_at != null ||
      row.revoked_at != null ||
      new Date(row.expires_at).getTime() <= consumedAt.getTime()
    ) {
      return null;
    }
    row.consumed_at = consumedAt.toISOString();
    return structuredClone(row);
  }

  async createToken(record) {
    const row = {
      id: `token-${this.tokens.length + 1}`,
      consent_id: record.consentId,
      user_id: record.userId,
      clerk_user_id: record.clerkUserId ?? null,
      client_id: record.clientId,
      scope: record.scope,
      family_id: record.familyId,
      parent_token_id: record.parentTokenId ?? null,
      access_token_hash: record.accessTokenHash,
      refresh_token_hash: record.refreshTokenHash,
      access_token_expires_at: record.accessTokenExpiresAt.toISOString(),
      refresh_token_expires_at: record.refreshTokenExpiresAt.toISOString(),
      revoked_at: null,
      revocation_reason: null,
      rotated_at: null,
      replaced_by_token_id: null,
      last_used_at: null
    };
    this.tokens.push(row);
    return structuredClone(row);
  }

  async markTokenRotated({ tokenId, replacedByTokenId, rotatedAt }) {
    const row = this.tokens.find((item) => item.id === tokenId);
    row.rotated_at = rotatedAt.toISOString();
    row.revoked_at = rotatedAt.toISOString();
    row.revocation_reason = 'refresh_rotated';
    row.replaced_by_token_id = replacedByTokenId;
  }

  async rotateRefreshToken({
    refreshTokenHash,
    clientId,
    rotatedAt,
    nextAccessTokenHash,
    nextRefreshTokenHash,
    nextAccessTokenExpiresAt,
    nextRefreshTokenExpiresAt
  }) {
    const source = this.tokens.find(
      (item) => item.refresh_token_hash === refreshTokenHash && item.client_id === clientId
    );
    if (!source) return { status: 'invalid' };

    const consent = this.consents.find((item) => item.id === source.consent_id) ?? null;
    if (!consent || consent.revoked_at) {
      await this.revokeConsentFamily({
        consentId: source.consent_id,
        revokedAt: rotatedAt,
        reason: 'consent_revoked'
      });
      return {
        status: 'consent_revoked',
        source_token: structuredClone(source),
        consent: consent ? structuredClone(consent) : null
      };
    }

    if (source.revoked_at || source.rotated_at) {
      await this.revokeConsentFamily({
        consentId: source.consent_id,
        revokedAt: rotatedAt,
        reason: 'refresh_replay_detected'
      });
      return {
        status: 'replayed',
        source_token: structuredClone(source),
        consent: structuredClone(consent)
      };
    }

    if (new Date(source.refresh_token_expires_at).getTime() <= rotatedAt.getTime()) {
      return {
        status: 'expired',
        source_token: structuredClone(source),
        consent: structuredClone(consent)
      };
    }

    const nextRow = await this.createToken({
      consentId: consent.id,
      userId: consent.user_id,
      clerkUserId: source.clerk_user_id ?? consent.clerk_user_id ?? null,
      clientId: consent.client_id,
      scope: consent.scope,
      familyId: source.family_id,
      parentTokenId: source.id,
      accessTokenHash: nextAccessTokenHash,
      refreshTokenHash: nextRefreshTokenHash,
      accessTokenExpiresAt: nextAccessTokenExpiresAt,
      refreshTokenExpiresAt: nextRefreshTokenExpiresAt
    });

    source.rotated_at = rotatedAt.toISOString();
    source.revoked_at = rotatedAt.toISOString();
    source.revocation_reason = 'refresh_rotated';
    source.replaced_by_token_id = nextRow.id;
    source.last_used_at = rotatedAt.toISOString();
    consent.last_used_at = rotatedAt.toISOString();

    return {
      status: 'rotated',
      source_token: structuredClone(source),
      next_token: structuredClone(nextRow),
      consent: structuredClone(consent)
    };
  }

  async findTokenByAccessHash(hash) {
    const row = this.tokens.find((item) => item.access_token_hash === hash);
    return row ? structuredClone(row) : null;
  }

  async findTokenByRefreshHash(hash) {
    const row = this.tokens.find((item) => item.refresh_token_hash === hash);
    return row ? structuredClone(row) : null;
  }

  async touchTokenUsage({ tokenId, consentId, usedAt }) {
    const timestamp = usedAt.toISOString();
    const token = this.tokens.find((item) => item.id === tokenId);
    const consent = this.consents.find((item) => item.id === consentId);
    token.last_used_at = timestamp;
    consent.last_used_at = timestamp;
  }

  async revokeConsentFamily({ consentId, revokedAt, reason }) {
    const timestamp = revokedAt.toISOString();
    const consent = this.consents.find((item) => item.id === consentId);
    if (consent && consent.revoked_at == null) consent.revoked_at = timestamp;
    this.tokens.forEach((token) => {
      if (token.consent_id === consentId && token.revoked_at == null) {
        token.revoked_at = timestamp;
        token.revocation_reason = reason ?? 'revoked';
      }
    });
    this.codes.forEach((code) => {
      if (code.consent_id === consentId && code.revoked_at == null) {
        code.revoked_at = timestamp;
      }
    });
  }

  async verifySupabaseUserAccessToken(accessToken) {
    return this.users.get(accessToken) ?? null;
  }
}

function makeApp(overrides = {}) {
  const repo = overrides.repo ?? new FakeRepo();
  const gymtrackClient = overrides.gymtrackClient ?? {};
  const now = overrides.now ?? (() => new Date('2026-08-03T00:00:00.000Z'));
  const env = overrides.env ?? {
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
  };
  const app = createApp({
    repo,
    gymtrackClient,
    now,
    env,
    config: {
      issuer: 'https://mcp.example',
      appUrl: 'https://gymtrack.example',
      webOrigin: 'https://gymtrack.example',
      port: 8787,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 60 * 60 * 24 * 90,
      authorizationCodeTtlSeconds: 600
    }
  });
  return { app, repo };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GymTrack MCP OAuth server', () => {
  it('redirects authorize requests into the GymTrack consent page', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'pkce-challenge',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('https://gymtrack.example/agent-consent');
    expect(response.headers.location).toContain('client_id=claude-desktop');
    expect(response.headers.location).toContain('state=opaque-state');
  });

  it('rejects authorize requests without a non-empty state value', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: '   ',
        code_challenge: 'pkce-challenge',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.error_description).toMatch(/state is required/i);
  });

  it('issues hashed access+refresh tokens and rotates refresh tokens', async () => {
    const fixedNow = new Date('2026-08-03T00:00:00.000Z');
    const { app, repo } = makeApp({ now: () => fixedNow });

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(decision.status).toBe(200);
    const redirectUrl = new URL(decision.body.redirectTo);
    const code = redirectUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    const verifier = 'verifier-123';
    // Override the stored PKCE challenge so the test can exchange the code with a known verifier.
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(200);
    expect(exchange.body.token_type).toBe('Bearer');
    expect(exchange.body.scope).toBe('history:read progression:read workouts:write');
    expect(repo.tokens).toHaveLength(1);
    expect(repo.tokens[0].access_token_hash).toBe(sha256Hex(exchange.body.access_token));
    expect(repo.tokens[0].refresh_token_hash).toBe(sha256Hex(exchange.body.refresh_token));
    expect(repo.tokens[0].access_token_hash).not.toBe(exchange.body.access_token);
    expect(repo.tokens[0].refresh_token_hash).not.toBe(exchange.body.refresh_token);

    const reusedCode = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        code,
        code_verifier: verifier
      });

    expect(reusedCode.status).toBe(400);
    expect(reusedCode.body.error).toBe('invalid_grant');

    const refresh = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: exchange.body.refresh_token
      });

    expect(refresh.status).toBe(200);
    expect(repo.tokens).toHaveLength(2);
    expect(repo.tokens[0].rotated_at).toBe(fixedNow.toISOString());
    expect(repo.tokens[1].parent_token_id).toBe(repo.tokens[0].id);

    const replay = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: exchange.body.refresh_token
      });

    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(repo.consents[0].revoked_at).toBe(fixedNow.toISOString());
  });

  it('cascades revocation across the token family when a rotated refresh token is replayed', async () => {
    const fixedNow = new Date('2026-08-04T00:00:00.000Z');
    const { app, repo } = makeApp({ now: () => fixedNow });

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    const verifier = 'verifier-family-cascade';
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);
    const code = new URL(decision.body.redirectTo).searchParams.get('code');

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(200);
    const originalRefreshToken = exchange.body.refresh_token;

    const rotation = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: originalRefreshToken
      });

    expect(rotation.status).toBe(200);
    const rotatedRefreshToken = rotation.body.refresh_token;

    expect(repo.tokens).toHaveLength(2);
    const sourceToken = repo.tokens[0];
    const replacementToken = repo.tokens[1];
    expect(replacementToken.parent_token_id).toBe(sourceToken.id);
    expect(sourceToken.rotated_at).toBe(fixedNow.toISOString());
    expect(sourceToken.revocation_reason).toBe('refresh_rotated');
    expect(replacementToken.revoked_at).toBeNull();
    expect(replacementToken.revocation_reason).toBeNull();

    const replay = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: originalRefreshToken
      });

    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');

    // Family cascade: the already-rotated source token keeps its original rotation
    // reason (the cascade skips rows whose revoked_at is already set), and the
    // replacement token — the one an attacker would actually try to use next —
    // is revoked with the dedicated cascade reason.
    expect(sourceToken.revocation_reason).toBe('refresh_rotated');
    expect(replacementToken.revoked_at).toBe(fixedNow.toISOString());
    expect(replacementToken.revocation_reason).toBe('refresh_replay_detected');
    expect(repo.consents[0].revoked_at).toBe(fixedNow.toISOString());

    // The replacement's refresh token must also be unusable after the cascade —
    // attempting to rotate it surfaces the now-revoked consent and returns
    // invalid_grant, not a new access token.
    const subsequentRefresh = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: rotatedRefreshToken
      });

    expect(subsequentRefresh.status).toBe(400);
    expect(subsequentRefresh.body.error).toBe('invalid_grant');
    expect(repo.tokens).toHaveLength(2);
  });

  it('revocation disables both MCP access and refresh-token exchange', async () => {
    const { app, repo } = makeApp();

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    const verifier = 'verifier-123';
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);
    const code = new URL(decision.body.redirectTo).searchParams.get('code');

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        code,
        code_verifier: verifier
      });

    const revoke = await request(app)
      .post('/oauth/revoke')
      .type('form')
      .send({ token: exchange.body.refresh_token });

    expect(revoke.status).toBe(200);

    const refresh = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: exchange.body.refresh_token
      });

    expect(refresh.status).toBe(400);
    expect(refresh.body.error).toBe('invalid_grant');

    const mcp = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${exchange.body.access_token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(mcp.status).toBe(401);
  });

  it('lists tools and enforces user isolation from the token identity', async () => {
    const { app, repo } = makeApp();
    const consent = await repo.upsertConsent({
      userId: 'user-1',
      clerkUserId: 'user_1clerkSubject',
      clientId: 'claude-desktop',
      scope: 'history:read progression:read workouts:write',
      grantedAt: new Date('2026-08-03T00:00:00.000Z')
    });
    await repo.createToken({
      consentId: consent.id,
      userId: 'user-1',
      clerkUserId: 'user_1clerkSubject',
      clientId: 'claude-desktop',
      scope: consent.scope,
      familyId: 'family-1',
      accessTokenHash: sha256Hex('oauth-access-token'),
      refreshTokenHash: sha256Hex('oauth-refresh-token'),
      accessTokenExpiresAt: new Date('2026-08-03T01:00:00.000Z'),
      refreshTokenExpiresAt: new Date('2026-11-01T00:00:00.000Z')
    });

    createPlannedWorkout.mockResolvedValueOnce({ plannedWorkoutId: 'plan-1', setCount: 1 });
    fetchWorkoutHistory.mockResolvedValueOnce({ workouts: [{ id: 'workout-1' }] });
    fetchExerciseProgression.mockResolvedValueOnce({ exerciseName: 'Bench Press', sets: [] });

    const list = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer oauth-access-token')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toEqual([
      'plan_workout',
      'read_history',
      'read_exercise_progression'
    ]);

    const call = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer oauth-access-token')
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'plan_workout',
          arguments: {
            scheduledFor: '2026-08-03',
            title: 'Push Day',
            userId: 'malicious-user',
            exercises: [{ name: 'Bench Press', sets: [{ reps: 5, weight: 80, unit: 'kg' }] }]
          }
        }
      });

    expect(call.status).toBe(200);
    expect(createPlannedWorkout).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ userId: 'user-1', consentId: consent.id })
    );
  });

  it('publishes the same machine-readable identity error code as the REST route', async () => {
    const { app, repo } = makeApp();
    const consent = await repo.upsertConsent({
      userId: 'user-1',
      clerkUserId: null,
      clientId: 'claude-desktop',
      scope: 'history:read progression:read workouts:write',
      grantedAt: new Date('2026-08-03T00:00:00.000Z')
    });
    await repo.createToken({
      consentId: consent.id,
      userId: 'user-1',
      clerkUserId: null,
      clientId: 'claude-desktop',
      scope: consent.scope,
      familyId: 'family-1',
      accessTokenHash: sha256Hex('oauth-access-token'),
      refreshTokenHash: sha256Hex('oauth-refresh-token'),
      accessTokenExpiresAt: new Date('2026-08-03T01:00:00.000Z'),
      refreshTokenExpiresAt: new Date('2026-11-01T00:00:00.000Z')
    });

    const callsBefore = createPlannedWorkout.mock.calls.length;
    const call = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer oauth-access-token')
      .send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'plan_workout',
          arguments: { scheduledFor: '2026-08-03', title: 'Push Day', exercises: [] }
        }
      });

    expect(call.status).toBe(409);
    expect(call.body.error.data.code).toBe('identity_not_linked');
    expect(createPlannedWorkout.mock.calls.length).toBe(callsBefore);
  });

  it('advertises the bearer challenge header on unauthenticated /mcp requests', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize' });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, message: 'Unauthorized.' }
    });
    expect(response.headers['www-authenticate']).toBe(
      'Bearer realm="gymtrack-mcp", resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"'
    );
  });

  it('advertises the bearer challenge header on unauthenticated /oauth/authorize/decision requests', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/authorize/decision')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      'Bearer realm="gymtrack-mcp", resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"'
    );
  });

  it('redacts token-shaped, bearer-prefixed, and supabase substrings from 500 error descriptions', async () => {
    class ThrowingRepo extends FakeRepo {
      async getOAuthClient() {
        const tokenLike = 'a'.repeat(40);
        const jwtLike = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload';
        const supabaseUrl = 'https://abcdefghijklmnop.supabase.co/rest/v1/foo';
        throw new Error(`Connection failed: ${tokenLike} Bearer ${jwtLike} ${supabaseUrl}`);
      }
    }
    const repo = new ThrowingRepo();
    const { app } = makeApp({ repo });

    const response = await request(app)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('server_error');
    const description = response.body.error_description;
    expect(description).not.toContain('a'.repeat(40));
    expect(description).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(description).not.toContain('supabase.co');
    expect(description).toContain('…[redacted]…');
    expect(description).toContain('…[redacted-supabase-url]…');
    // 80-char cap with one trailing ellipsis if truncation occurred
    expect(description.length).toBeLessThanOrEqual(81);
  });

  it('rejects openclaw token exchange when no consent row exists for (user_id, openclaw)', async () => {
    const { app, repo } = makeApp();

    // Build an authorization code that points at a consent_id that does not
    // exist in the repo. This mirrors the "consent row never written" condition
    // AC4 locks against: a fresh OpenClaw install attempting the PKCE dance
    // against a user who has never approved the new client_id.
    const code = 'openclaw-orphan-consent-code';
    const verifier = 'openclaw-orphan-verifier';
    await repo.createAuthorizationCode({
      consentId: 'consent-does-not-exist',
      userId: 'user-1',
      clientId: 'openclaw',
      codeHash: sha256Hex(code),
      redirectUri: 'http://127.0.0.1:8789/callback',
      scope: 'history:read progression:read workouts:write',
      codeChallenge: pkceChallengeForVerifier(verifier),
      codeChallengeMethod: 'S256',
      expiresAt: new Date('2026-08-15T01:00:00.000Z')
    });

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'openclaw',
        redirect_uri: 'http://127.0.0.1:8789/callback',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(400);
    expect(exchange.body.error).toBe('invalid_grant');
    expect(exchange.body.error_description).toMatch(/consent/i);
    expect(repo.tokens).toHaveLength(0);
  });

  it('rejects openclaw authorize requests with a redirect_uri that is not registered for the client', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: 'openclaw',
        redirect_uri: 'https://attacker.example/callback',
        scope: 'history:read',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_client');
    expect(response.body.error_description).toBe(
      'redirect_uri is not registered for this client.'
    );
  });

  it('advertises registration_endpoint and registration_endpoint_auth_methods_supported in discovery', async () => {
    const { app } = makeApp();

    const response = await request(app).get('/.well-known/oauth-authorization-server');

    expect(response.status).toBe(200);
    expect(response.body.registration_endpoint).toBe('https://mcp.example/oauth/register');
    expect(response.body.registration_endpoint_auth_methods_supported).toEqual(['none']);
  });

  it('registers a valid dynamic client and stores the metadata (no client_secret issued)', async () => {
    const { app, repo } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/callback'],
        client_name: 'Test MCP',
        token_endpoint_auth_method: 'none',
        software_id: 'test-mcp',
        software_version: '1.0.0'
      });

    expect(response.status).toBe(201);
    expect(response.body.client_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(response.body.client_id_issued_at).toBe(
      Math.floor(new Date('2026-08-03T00:00:00.000Z').getTime() / 1000)
    );
    // RFC 7591 §3.2.1 — the registration response MUST echo the registered
    // redirect_uris so the client can confirm what the server stored.
    expect(response.body.redirect_uris).toEqual(['http://127.0.0.1:8789/callback']);
    expect(response.body).not.toHaveProperty('client_secret');
    expect(response.body).not.toHaveProperty('client_secret_expires_at');

    const stored = repo.clients.find((client) => client.client_id === response.body.client_id);
    expect(stored).toBeDefined();
    expect(stored.registration_type).toBe('dynamic');
    expect(stored.client_name).toBe('Test MCP');
    expect(stored.redirect_uris).toEqual(['http://127.0.0.1:8789/callback']);
    expect(stored.software_id).toBe('test-mcp');
    expect(stored.software_version).toBe('1.0.0');
    expect(stored.registered_at).toBe('2026-08-03T00:00:00.000Z');
  });

  it('returns 202 with no body for `notifications/initialized` (no JSON-RPC response)', async () => {
    const { app, repo } = makeApp();
    const consent = await repo.upsertConsent({
      userId: 'user-1',
      clerkUserId: 'user_1clerkSubject',
      clientId: 'claude-desktop',
      scope: 'history:read progression:read workouts:write',
      grantedAt: new Date('2026-08-03T00:00:00.000Z')
    });
    await repo.createToken({
      consentId: consent.id,
      userId: 'user-1',
      clerkUserId: 'user_1clerkSubject',
      clientId: 'claude-desktop',
      scope: consent.scope,
      familyId: 'family-1',
      accessTokenHash: sha256Hex('oauth-access-token'),
      refreshTokenHash: sha256Hex('oauth-refresh-token'),
      accessTokenExpiresAt: new Date('2026-08-03T01:00:00.000Z'),
      refreshTokenExpiresAt: new Date('2026-11-01T00:00:00.000Z')
    });

    // The notification has no `id` and no `result`; the server MUST NOT send
    // a JSON-RPC response. We acknowledge it with HTTP 202 + empty body so
    // the client can move on to `tools/list` on the same bearer token.
    const initialized = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer oauth-access-token')
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    expect(initialized.status).toBe(202);
    expect(initialized.text).toBe('');
    expect(initialized.headers['content-length']).toBe('0');

    // And the follow-up `tools/list` still works on the same bearer token.
    const list = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer oauth-access-token')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toEqual([
      'plan_workout',
      'read_history',
      'read_exercise_progression'
    ]);
  });

  it('rejects registration when redirect_uris is missing', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Test MCP' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.error_description).toMatch(/redirect_uris is required/i);
  });

  it('rejects registration when redirect_uris is empty', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [] });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_redirect_uri');
  });

  it('rejects registration when a redirect_uri contains a wildcard', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: ['https://*.example.com/cb'] });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_redirect_uri');
    expect(response.body.error_description).toMatch(/wildcards/i);
  });

  it('rejects registration when a redirect_uri contains a fragment', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: ['https://example.com/cb#foo'] });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_redirect_uri');
  });

  it('rejects registration when a redirect_uri uses javascript: scheme', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: ["javascript:alert('xss')"] });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_redirect_uri');
  });

  it("rejects registration when token_endpoint_auth_method is not 'none'", async () => {
    const { app } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['https://example.com/cb'],
        token_endpoint_auth_method: 'client_secret_basic'
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_client_metadata');
    expect(response.body.error_description).toMatch(/token_endpoint_auth_method/);
  });

  it('silently drops unknown fields on registration per RFC 7591 §2', async () => {
    const { app, repo } = makeApp();

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['https://example.com/cb'],
        client_name: 'Test MCP',
        extra_unknown_field: 'foo',
        another_extra: { nested: 'bar' }
      });

    expect(response.status).toBe(201);
    const stored = repo.clients.find((client) => client.client_id === response.body.client_id);
    expect(stored.extra_unknown_field).toBeUndefined();
    expect(stored.another_extra).toBeUndefined();
  });

  it('blocks dynamic clients from token exchange without an active consent (AC5)', async () => {
    const { app, repo } = makeApp();

    const registration = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/cb'],
        client_name: 'MCP-Unconsented'
      });
    expect(registration.status).toBe(201);
    const clientId = registration.body.client_id;

    // Manually write an authorization code that points at a consent_id which
    // does not exist in the repo. Mirrors the regression test for the openclaw
    // static row, but for a freshly-registered dynamic client.
    const code = 'dynamic-orphan-consent-code';
    const verifier = 'dynamic-orphan-verifier';
    await repo.createAuthorizationCode({
      consentId: 'consent-does-not-exist',
      userId: 'user-1',
      clientId,
      codeHash: sha256Hex(code),
      redirectUri: 'http://127.0.0.1:8789/cb',
      scope: 'history:read progression:read workouts:write',
      codeChallenge: pkceChallengeForVerifier(verifier),
      codeChallengeMethod: 'S256',
      expiresAt: new Date('2026-08-15T01:00:00.000Z')
    });

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:8789/cb',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(400);
    expect(exchange.body.error).toBe('invalid_grant');
    expect(exchange.body.error_description).toMatch(/consent/i);
    expect(repo.tokens).toHaveLength(0);
  });

  it('exchanges a code for a dynamic client and serves MCP tools/list after consent is granted', async () => {
    const { app, repo } = makeApp();

    const registration = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/cb'],
        client_name: 'MCP-Happy'
      });
    expect(registration.status).toBe(201);
    const clientId = registration.body.client_id;

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:8789/cb',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(decision.status).toBe(200);
    const verifier = 'dynamic-happy-verifier';
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);
    const code = new URL(decision.body.redirectTo).searchParams.get('code');

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:8789/cb',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(200);
    expect(exchange.body.token_type).toBe('Bearer');

    const list = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${exchange.body.access_token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toEqual([
      'plan_workout',
      'read_history',
      'read_exercise_progression'
    ]);
  });

  it('revokes dynamic-client tokens across the family via /oauth/revoke', async () => {
    const { app, repo } = makeApp();

    const registration = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/cb'],
        client_name: 'MCP-Revoke'
      });
    const clientId = registration.body.client_id;

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:8789/cb',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    const verifier = 'dynamic-revoke-verifier';
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);
    const code = new URL(decision.body.redirectTo).searchParams.get('code');

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:8789/cb',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(200);

    const revoke = await request(app)
      .post('/oauth/revoke')
      .type('form')
      .send({ token: exchange.body.refresh_token });

    expect(revoke.status).toBe(200);

    const list = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${exchange.body.access_token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(list.status).toBe(401);
    expect(repo.consents[0].revoked_at).toBe('2026-08-03T00:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// AC4 regression coverage for POST /oauth/register.
//
// The pre-2026-12-07 suite only exercised the stubbed FakeRepo happy path,
// so the real Supabase insert (the request that actually failed in
// production) had no coverage at all. These tests pin the real repo path and
// the new error contract.
// ---------------------------------------------------------------------------

function makeFakeSupabaseClient() {
  const inserted = [];
  const client = {
    from(table) {
      return {
        insert(row) {
          inserted.push({ table, row });
          return {
            select() {
              return {
                async single() {
                  return { data: { ...row }, error: null };
                }
              };
            }
          };
        }
      };
    }
  };
  return { client, inserted };
}

describe('POST /oauth/register — repo path and error contract', () => {
  it('registers a dynamic client through the real Supabase repo path (AC4)', async () => {
    const { client, inserted } = makeFakeSupabaseClient();
    const { app } = makeApp({ repo: createSupabaseRepo({ client }) });

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/callback'],
        client_name: 'OpenClaw',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      });

    expect(response.status).toBe(201);
    expect(response.body.client_id).toEqual(expect.any(String));
    expect(response.body.client_id_issued_at).toEqual(expect.any(Number));
    expect(response.body.redirect_uris).toEqual(['http://127.0.0.1:8789/callback']);
    expect(response.body).not.toHaveProperty('client_secret');

    expect(inserted).toHaveLength(1);
    expect(inserted[0].table).toBe('gymtrack_oauth_clients');
    expect(inserted[0].row.client_id).toBe(response.body.client_id);
    expect(inserted[0].row.client_name).toBe('OpenClaw');
    expect(inserted[0].row.redirect_uris).toEqual(['http://127.0.0.1:8789/callback']);
    expect(inserted[0].row.registration_type).toBe('dynamic');
  });

  it('maps a transport failure to a stable server_error and logs the cause chain', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND project.supabase.co'), {
      code: 'ENOTFOUND',
      hostname: 'project.supabase.co'
    });
    const failure = new TypeError('fetch failed');
    failure.cause = cause;
    const repo = {
      async createDynamicOAuthClient() {
        throw failure;
      }
    };
    const { app } = makeApp({ repo });

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/callback'],
        client_name: 'OpenClaw'
      });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('server_error');
    expect(response.body.error_description).not.toContain('fetch failed');
    expect(response.body.error_description).not.toContain('TypeError');
    expect(response.body.error_description).not.toContain('supabase.co');

    const logged = consoleError.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('oauth.register');
    expect(logged).toContain('ENOTFOUND');
    expect(logged).toContain('project.supabase.co');
    consoleError.mockRestore();
  });

  it('logs the upstream message for a PostgREST-shaped failure without leaking it to the client', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A PostgREST/HTTP failure (rotated service-role key -> 401, missing RLS
    // permission -> 403, missing table/column -> 404 / PGRST205) has no
    // `error.cause` and an empty `error.code`; the useful fields are on
    // `message` / `details` / `hint`. Before the server log carried them, the
    // whole class logged as {"reason":null,"code":"","host":null}.
    const failure = Object.assign(new Error('JWT expired'), {
      name: 'PostgrestError',
      code: '',
      details: 'role "service_role" for statement failed',
      hint: 'Verify the service role key'
    });
    const repo = {
      async createDynamicOAuthClient() {
        throw failure;
      }
    };
    const { app } = makeApp({ repo });

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/callback'],
        client_name: 'OpenClaw'
      });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('server_error');
    expect(response.body.error_description).not.toContain('JWT expired');
    expect(response.body.error_description).not.toContain('service role key');

    const logged = consoleError.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('oauth.register');
    expect(logged).toContain('PostgrestError');
    expect(logged).toContain('JWT expired');
    // JSON-encoded in the log line, so assert the parts, not the quoting.
    expect(logged).toContain('service_role');
    expect(logged).toContain('for statement failed');
    expect(logged).toContain('Verify the service role key');
    consoleError.mockRestore();
  });

  it('maps a misconfigured project URL to temporarily_unavailable without leaking it', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = {
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
    };
    const { app } = makeApp({ env, repo: createSupabaseRepo({ env }) });

    const response = await request(app)
      .post('/oauth/register')
      .send({
        redirect_uris: ['http://127.0.0.1:8789/callback'],
        client_name: 'OpenClaw'
      });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('temporarily_unavailable');
    expect(response.body.error_description).not.toContain('127.0.0.1');
    expect(response.body.error_description).not.toContain('test-service-role-key');
    consoleError.mockRestore();
  });

  it('reports degraded health when the project URL is invalid', async () => {
    const { app } = makeApp({ env: { SUPABASE_URL: 'not-a-url' } });

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('degraded');
    expect(response.body.service).toBe('gymtrack-mcp');
    expect(response.body.degradedReason).toBe('malformed_project_url');
  });
});

describe('GymTrack MCP OAuth — Clerk identity', () => {
  it('carries the Clerk identity on the consent, the code and the token', async () => {
    const fixedNow = new Date('2026-12-10T00:00:00.000Z');
    const { app, repo } = makeApp({ now: () => fixedNow });

    const decision = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read progression:read workouts:write',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(decision.status).toBe(200);
    expect(repo.consents[0].user_id).toBe('user-1');
    expect(repo.consents[0].clerk_user_id).toBe('user_2clerkSubject');
    expect(repo.codes[0].user_id).toBe('user-1');
    expect(repo.codes[0].clerk_user_id).toBe('user_2clerkSubject');

    const verifier = 'verifier-clerk-identity';
    repo.codes[0].code_challenge = pkceChallengeForVerifier(verifier);
    const code = new URL(decision.body.redirectTo).searchParams.get('code');

    const exchange = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        code,
        code_verifier: verifier
      });

    expect(exchange.status).toBe(200);
    expect(repo.tokens).toHaveLength(1);
    expect(repo.tokens[0].user_id).toBe('user-1');
    expect(repo.tokens[0].clerk_user_id).toBe('user_2clerkSubject');

    const refresh = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: 'claude-desktop',
        refresh_token: exchange.body.refresh_token
      });

    expect(refresh.status).toBe(200);
    expect(repo.tokens).toHaveLength(2);
    // The rotated token row carries the same Clerk subject.
    expect(repo.tokens[1].clerk_user_id).toBe('user_2clerkSubject');
  });

  it('rejects a caller with no GymTrack profile and writes nothing', async () => {
    const { app, repo } = makeApp();

    const response = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer token-without-profile')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.error_description).toMatch(/not linked to a GymTrack profile/i);
    expect(repo.consents).toHaveLength(0);
    expect(repo.codes).toHaveLength(0);
  });

  it('rejects a caller whose profile has no Clerk identity and writes nothing', async () => {
    const repo = new FakeRepo();
    repo.profiles.set('supabase-user-token', { userId: 'user-1', clerkUserId: null });
    const { app } = makeApp({ repo });

    const response = await request(app)
      .post('/oauth/authorize/decision')
      .set('Authorization', 'Bearer supabase-user-token')
      .send({
        approve: true,
        client_id: 'claude-desktop',
        redirect_uri: 'https://claude.example/callback',
        scope: 'history:read',
        state: 'opaque-state',
        code_challenge: 'dmVyLWNoYWxsZW5nZQ',
        code_challenge_method: 'S256'
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.error_description).toMatch(/no linked GymTrack identity/i);
    expect(repo.consents).toHaveLength(0);
    expect(repo.codes).toHaveLength(0);
  });
});

describe('Supabase project URL contract', () => {
  it('prefers SUPABASE_URL and accepts VITE_SUPABASE_URL as a documented fallback', () => {
    const canonical = resolveSupabaseProject({
      SUPABASE_URL: 'https://canonical.supabase.co',
      VITE_SUPABASE_URL: 'https://fallback.supabase.co'
    });
    expect(canonical.ok).toBe(true);
    expect(canonical.source).toBe('SUPABASE_URL');
    expect(canonical.host).toBe('canonical.supabase.co');

    const fallback = resolveSupabaseProject({ VITE_SUPABASE_URL: 'https://fallback.supabase.co' });
    expect(fallback.ok).toBe(true);
    expect(fallback.source).toBe('VITE_SUPABASE_URL');
  });

  it('rejects a missing, malformed, non-https, or loopback project URL', () => {
    expect(resolveSupabaseProject({}).reason).toBe('missing_project_url');
    expect(resolveSupabaseProject({ SUPABASE_URL: 'not a url' }).reason).toBe('malformed_project_url');
    expect(resolveSupabaseProject({ SUPABASE_URL: 'http://project.supabase.co' }).reason).toBe(
      'project_url_not_https'
    );
    expect(resolveSupabaseProject({ SUPABASE_URL: 'https://localhost:54321' }).reason).toBe(
      'loopback_project_host'
    );
  });
});
