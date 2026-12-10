// services/gymtrack-mcp/test/webOrigins.test.js
//
// CORS allow-list behaviour for the GymTrack browser origins (task 6f49fd94).
//
// The Fly-hosted service answers the browser telemetry relay and the agent
// consent flow. The production SPA runs on the canonical host while the
// agent consent flow still runs on the legacy Vercel host, so the service
// has to allow more than one web origin — but only the configured ones, and
// a mistyped origin must not be swallowed silently.

import { describe, expect, it } from 'vitest';
import request from 'supertest';

const { loadConfig, parseWebOrigins } = await import('../src/config.js');
const { createApp } = await import('../src/app.js');

const PRIMARY_ORIGIN = 'https://gymtrack.example';
const SECOND_ORIGIN = 'https://gymtrack.example.co.nz';

function makeApp(configOverrides = {}) {
  const env = {
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
  };
  const app = createApp({
    repo: { marker: 'repo' },
    gymtrackClient: { marker: 'supabase-admin-client' },
    now: () => new Date('2026-12-10T00:00:00.000Z'),
    env,
    config: {
      issuer: 'https://mcp.example',
      appUrl: PRIMARY_ORIGIN,
      webOrigin: PRIMARY_ORIGIN,
      port: 8787,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 60 * 60 * 24 * 90,
      authorizationCodeTtlSeconds: 600,
      ...configOverrides
    }
  });
  return { app };
}

describe('parseWebOrigins', () => {
  it('returns an empty list when the env var is absent', () => {
    expect(parseWebOrigins(undefined)).toEqual([]);
    expect(parseWebOrigins('')).toEqual([]);
  });

  it('normalises a trailing slash and drops duplicates', () => {
    expect(parseWebOrigins('https://gymtrack.example/, https://gymtrack.example')).toEqual([
      'https://gymtrack.example'
    ]);
  });

  it('keeps every distinct origin in the configured order', () => {
    expect(parseWebOrigins(`${PRIMARY_ORIGIN}, ${SECOND_ORIGIN}`)).toEqual([
      PRIMARY_ORIGIN,
      SECOND_ORIGIN
    ]);
  });

  it('throws on an invalid origin instead of dropping it silently', () => {
    expect(() => parseWebOrigins('gymtrack.example')).toThrow(/GYMTRACK_WEB_ORIGINS/);
    expect(() => parseWebOrigins('ftp://gymtrack.example')).toThrow(/GYMTRACK_WEB_ORIGINS/);
  });
});

describe('loadConfig web origins', () => {
  it('allows the primary origin alone when no list is configured', () => {
    const config = loadConfig({ GYMTRACK_APP_URL: PRIMARY_ORIGIN });
    expect(config.webOrigin).toBe(PRIMARY_ORIGIN);
    expect(config.webOrigins).toEqual([PRIMARY_ORIGIN]);
  });

  it('adds the configured origins on top of the primary origin', () => {
    const config = loadConfig({
      GYMTRACK_APP_URL: PRIMARY_ORIGIN,
      GYMTRACK_WEB_ORIGIN: PRIMARY_ORIGIN,
      GYMTRACK_WEB_ORIGINS: SECOND_ORIGIN
    });
    expect(config.webOrigins).toEqual([PRIMARY_ORIGIN, SECOND_ORIGIN]);
  });
});

describe('CORS preflight', () => {
  it('answers a preflight from a configured origin with the allow-origin header', async () => {
    const { app } = makeApp({ webOrigins: [PRIMARY_ORIGIN, SECOND_ORIGIN] });

    const response = await request(app)
      .options('/api/telemetry')
      .set('Origin', SECOND_ORIGIN);

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(SECOND_ORIGIN);
    expect(response.headers.vary).toBe('Origin');
  });

  it('answers a preflight from the primary origin with the allow-origin header', async () => {
    const { app } = makeApp({ webOrigins: [PRIMARY_ORIGIN, SECOND_ORIGIN] });

    const response = await request(app)
      .options('/api/telemetry')
      .set('Origin', PRIMARY_ORIGIN);

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(PRIMARY_ORIGIN);
  });

  it('does not allow an origin that is not on the list', async () => {
    const { app } = makeApp({ webOrigins: [PRIMARY_ORIGIN, SECOND_ORIGIN] });

    const response = await request(app)
      .options('/api/telemetry')
      .set('Origin', 'https://attacker.example');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('still allows the primary origin for a config that only sets webOrigin', async () => {
    const { app } = makeApp();

    const response = await request(app)
      .options('/api/telemetry')
      .set('Origin', PRIMARY_ORIGIN);

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(PRIMARY_ORIGIN);
  });
});
