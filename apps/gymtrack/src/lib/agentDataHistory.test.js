// apps/gymtrack/src/lib/agentDataHistory.test.js
//
// Pure-function contract tests for the shared GymTrack agent-data module
// (apps/gymtrack/server/agentData.js) — the history limit parser.
//
// The Vercel serverless wrapper for these routes moved to the Fly-hosted
// GymTrack MCP service (task 6f49fd94, WS3). Its route-level contract tests
// now live in services/gymtrack-mcp/test/agentApi.test.js; this file keeps
// the pure-function guarantees owned by the shared module.

import { describe, expect, it } from 'vitest';
import {
  HISTORY_DEFAULT_LIMIT as DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT as MAX_LIMIT,
  HISTORY_MIN_LIMIT as MIN_LIMIT,
  parseHistoryLimit as parseLimit
} from '../../server/agentData.js';

describe('parseLimit', () => {
  it('returns the default when the param is missing or empty', () => {
    expect(parseLimit(null)).toBe(DEFAULT_LIMIT);
    expect(parseLimit(undefined)).toBe(DEFAULT_LIMIT);
    expect(parseLimit('')).toBe(DEFAULT_LIMIT);
  });

  it('parses a valid integer in the allowed range', () => {
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('25')).toBe(25);
    expect(parseLimit(String(MAX_LIMIT))).toBe(MAX_LIMIT);
  });

  it('rejects values below the minimum', () => {
    expect(parseLimit('0')).toMatch(/between/);
    expect(parseLimit('-3')).toMatch(/between/);
  });

  it('rejects values above the maximum', () => {
    expect(parseLimit(String(MAX_LIMIT + 1))).toMatch(/between/);
  });

  it('rejects non-integer values', () => {
    expect(parseLimit('1.5')).toMatch(/between/);
    expect(parseLimit('abc')).toMatch(/between/);
  });

  it('rejects objects passed as the limit', () => {
    expect(parseLimit({})).toMatch(/string/);
    expect(parseLimit([])).toMatch(/string/);
  });

  it('caps the accepted range to MIN_LIMIT..MAX_LIMIT', () => {
    expect(MIN_LIMIT).toBe(1);
    expect(MAX_LIMIT).toBe(50);
  });
});
