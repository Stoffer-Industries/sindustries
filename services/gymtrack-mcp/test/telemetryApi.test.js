// services/gymtrack-mcp/test/telemetryApi.test.js
//
// Contract tests for the Fly-hosted GymTrack browser telemetry relay
// (task 6f49fd94, AC1/AC4). The relay is the trust boundary between an
// untrusted browser and the hosted Grafana Cloud credentials, so its token
// check, size caps, redaction and forwarding contract are asserted directly
// against the Fly route.
//
// The relay semantics are shared with the Vercel serverless adapter
// (apps/gymtrack/api/telemetry.js) through apps/gymtrack/server/telemetryRelay.js,
// so these tests cover both hosts' behaviour.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

const { createApp } = await import('../src/app.js');

const RELAY_TOKEN = 'relay-token-under-test';
const originalFetch = globalThis.fetch;

const VALID_EVENT = {
  environment: 'production',
  release: '2026-12-10',
  route: '/dashboard',
  operation: 'load_workouts',
  provider: null,
  errorCode: 'E_TEST',
  status: 'failed',
  message: 'boom',
  stack: null,
  userAgent: 'vitest',
  timestamp: '2026-12-10T00:00:00.000Z',
  source: 'window.error'
};

function makeApp(overrides = {}) {
  const env = {
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    TELEMETRY_RELAY_TOKEN: RELAY_TOKEN,
    ...(overrides.env ?? {})
  };

  const app = createApp({
    repo: { marker: 'repo' },
    gymtrackClient: { marker: 'supabase-admin-client' },
    now: overrides.now ?? (() => new Date('2026-12-10T00:00:00.000Z')),
    env,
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
      agentIdentityRateLimitMax: 3,
      telemetryRateLimitMax: overrides.telemetryRateLimitMax ?? 120,
      telemetryRateLimitWindowMs: 60_000
    }
  });
  return { app };
}

function authed(token = RELAY_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

describe('gymtrack telemetry relay on Fly', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('answers 405 with an Allow header for a non-POST method', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/api/telemetry');
    expect(response.status).toBe(405);
    expect(response.body).toEqual({ error: 'method_not_allowed' });
    expect(response.headers.allow).toBe('POST');
  });

  it('rejects a request without a bearer token with 401 invalid_token', async () => {
    const { app } = makeApp();
    const response = await request(app).post('/api/telemetry').send(VALID_EVENT);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid_token' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects a request with the wrong relay token with 401 invalid_token', async () => {
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/telemetry')
      .set(authed('not-the-relay-token'))
      .send(VALID_EVENT);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid_token' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with 400 invalid_request', async () => {
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request', message: 'invalid_json' });
  });

  it('rejects a payload with a missing required field with 400', async () => {
    const { app } = makeApp();
    const { environment, ...withoutEnvironment } = VALID_EVENT;
    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send(withoutEnvironment);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'invalid_request',
      message: 'missing_or_invalid_field:environment'
    });
  });

  it('rejects a body over the raw size cap with 413 payload_too_large', async () => {
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send({ ...VALID_EVENT, message: 'x'.repeat(40 * 1024) });
    expect(response.status).toBe(413);
    expect(response.body).toEqual({ error: 'payload_too_large' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('answers 204 without forwarding when the relay is not configured', async () => {
    const { app } = makeApp();
    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send(VALID_EVENT);
    expect(response.status).toBe(204);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('forwards a redacted event to the Grafana endpoint with the server-held credential', async () => {
    const { app } = makeApp({
      env: {
        GRAFANA_CLOUD_OTLP_ENDPOINT: 'https://logs.example.grafana.net',
        GRAFANA_CLOUD_OTLP_HEADERS: 'Authorization=Basic dGVzdA=='
      }
    });

    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send({ ...VALID_EVENT, message: 'failed for user@example.com' });

    expect(response.status).toBe(204);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('https://logs.example.grafana.net/otlp/v1/logs');
    expect(init.headers.Authorization).toBe('Basic dGVzdA==');

    const forwarded = JSON.parse(init.body);
    const event = JSON.parse(forwarded.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue);
    expect(event.message).toBe('failed for [redacted-email]');
    expect(event.environment).toBe('production');
    expect(event.source).toBe('window.error');
  });

  it('answers 502 upstream_failure when the Grafana endpoint rejects the push', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const { app } = makeApp({
      env: {
        GRAFANA_CLOUD_OTLP_ENDPOINT: 'https://logs.example.grafana.net',
        GRAFANA_CLOUD_OTLP_HEADERS: 'Authorization=Basic dGVzdA=='
      }
    });

    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send(VALID_EVENT);

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: 'upstream_failure', message: 'otlp_401' });
  });

  it('answers 502 misconfigured_endpoint when the operator config cannot resolve a transport', async () => {
    const { app } = makeApp({
      env: {
        GRAFANA_CLOUD_OTLP_ENDPOINT: 'https://otlp-gateway-prod.example.grafana.net/otlp/v1/traces',
        GRAFANA_CLOUD_OTLP_HEADERS: 'Authorization=Basic dGVzdA=='
      }
    });

    const response = await request(app)
      .post('/api/telemetry')
      .set(authed())
      .send(VALID_EVENT);

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('misconfigured_endpoint');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rate limits a single caller with 429 rate_limited', async () => {
    const { app } = makeApp({ telemetryRateLimitMax: 2 });
    const post = () =>
      request(app).post('/api/telemetry').set(authed()).send(VALID_EVENT);

    expect((await post()).status).toBe(204);
    expect((await post()).status).toBe(204);

    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'rate_limited' });
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
