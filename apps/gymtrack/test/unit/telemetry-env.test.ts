import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_SHA = process.env.GT_TELEMETRY_E2E_SHA;
const ORIGINAL_RELAY_URL = process.env.GT_TELEMETRY_E2E_RELAY_URL;
const DEFAULT_SHA = 'e2e00000000000000000000000000000000000000';
const DEFAULT_RELAY_URL = 'http://127.0.0.1:5179/fly-relay/api/telemetry';

/**
 * Load the telemetry e2e env module with a specific
 * `GT_TELEMETRY_E2E_SHA` in the environment.
 *
 * The module reads the variable at import time, so the registry is reset
 * before every import to pick up the current value.
 */
async function loadModule(sha: string | undefined) {
  vi.resetModules();
  if (sha === undefined) {
    delete process.env.GT_TELEMETRY_E2E_SHA;
  } else {
    process.env.GT_TELEMETRY_E2E_SHA = sha;
  }
  return import('../e2e/telemetry-env');
}

describe('telemetry e2e build identifier', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (ORIGINAL_SHA === undefined) {
      delete process.env.GT_TELEMETRY_E2E_SHA;
    } else {
      process.env.GT_TELEMETRY_E2E_SHA = ORIGINAL_SHA;
    }
  });

  it('falls back to the synthetic sha when no override is supplied', async () => {
    const mod = await loadModule(undefined);
    expect(mod.TELEMETRY_E2E_COMMIT_SHA).toBe(DEFAULT_SHA);
  });

  it('accepts a SHA-like hex value', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const mod = await loadModule(sha);
    expect(mod.TELEMETRY_E2E_COMMIT_SHA).toBe(sha);
  });

  it('accepts a short hex sha and trims surrounding whitespace', async () => {
    const mod = await loadModule('  abc1234  ');
    expect(mod.TELEMETRY_E2E_COMMIT_SHA).toBe('abc1234');
  });

  it.each([
    ['command substitution', 'e2e0000$(whoami)'],
    ['a command separator', 'e2e0000; touch /tmp/pwned'],
    ['an extra shell argument', 'e2e0000 --rm'],
    ['non-hex characters', 'zzzzzzz'],
    ['a backtick', 'e2e0000`id`'],
    ['more than 64 characters', 'a'.repeat(65)],
  ])('rejects a value carrying %s', async (_label, value) => {
    await expect(loadModule(value)).rejects.toThrow(
      /GT_TELEMETRY_E2E_SHA must be a SHA-like hex string/
    );
  });
});

describe('telemetry e2e relay url', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (ORIGINAL_RELAY_URL === undefined) {
      delete process.env.GT_TELEMETRY_E2E_RELAY_URL;
    } else {
      process.env.GT_TELEMETRY_E2E_RELAY_URL = ORIGINAL_RELAY_URL;
    }
  });

  it('falls back to the local dev-server path when no override is supplied', async () => {
    vi.resetModules();
    delete process.env.GT_TELEMETRY_E2E_RELAY_URL;
    const mod = await import('../e2e/telemetry-env');
    expect(mod.TELEMETRY_E2E_RELAY_URL).toBe(DEFAULT_RELAY_URL);
  });

  it('accepts an http URL on the local dev server', async () => {
    const mod = await import('../e2e/telemetry-env');
    expect(mod.resolveTelemetryE2eRelayUrl('http://127.0.0.1:5179/other/api/telemetry')).toBe(
      'http://127.0.0.1:5179/other/api/telemetry'
    );
  });

  it('accepts the localhost form and trims surrounding whitespace', async () => {
    const mod = await import('../e2e/telemetry-env');
    expect(mod.resolveTelemetryE2eRelayUrl('  http://localhost:5179/relay/api/telemetry  ')).toBe(
      'http://localhost:5179/relay/api/telemetry'
    );
  });

  it.each([
    ['a non-local host', 'https://gymtrack-mcp.fly.dev/api/telemetry'],
    ['a non-http scheme', 'file:///tmp/telemetry'],
    ['a command substitution', 'http://127.0.0.1:5179/$(whoami)/api/telemetry'],
    ['a command separator', 'http://127.0.0.1:5179/api/telemetry; touch /tmp/pwned'],
    ['an extra shell argument', 'http://127.0.0.1:5179/api/telemetry --rm'],
    ['a backtick', 'http://127.0.0.1:5179/`id`/api/telemetry'],
    ['a query string', 'http://127.0.0.1:5179/api/telemetry?x=1'],
  ])('rejects a value carrying %s', async (_label, value) => {
    const mod = await import('../e2e/telemetry-env');
    expect(() => mod.resolveTelemetryE2eRelayUrl(value)).toThrow(
      /GT_TELEMETRY_E2E_RELAY_URL must be an http URL on the local dev server/
    );
  });
});
