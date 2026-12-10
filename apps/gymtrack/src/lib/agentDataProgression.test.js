// apps/gymtrack/src/lib/agentDataProgression.test.js
//
// Pure-function contract tests for the shared GymTrack agent-data module
// (apps/gymtrack/server/agentData.js) — exercise-name normalisation, the
// ilike escaping helper and the progression limit parser.
//
// The Vercel serverless wrapper for these routes moved to the Fly-hosted
// GymTrack MCP service (task 6f49fd94, WS3). Its route-level contract tests
// now live in services/gymtrack-mcp/test/agentApi.test.js; this file keeps
// the pure-function guarantees owned by the shared module.

import { describe, expect, it } from 'vitest';
import {
  EXERCISE_NAME_MAX_LENGTH,
  PROGRESSION_DEFAULT_LIMIT as DEFAULT_LIMIT,
  PROGRESSION_MAX_LIMIT as MAX_LIMIT,
  PROGRESSION_MIN_LIMIT as MIN_LIMIT,
  escapeIlikePattern,
  exerciseNameErrorMessage,
  normalizeExerciseName,
  parseProgressionLimit as parseLimit
} from '../../server/agentData.js';

describe('escapeIlikePattern', () => {
  it('escapes backslashes, percent, and underscore', () => {
    expect(escapeIlikePattern('100%')).toBe('100\\%');
    expect(escapeIlikePattern('leg_day')).toBe('leg\\_day');
    expect(escapeIlikePattern('a\\b')).toBe('a\\\\b');
  });

  it('leaves ordinary characters untouched', () => {
    expect(escapeIlikePattern('Bench Press')).toBe('Bench Press');
    expect(escapeIlikePattern('Café')).toBe('Café');
  });

  it('coerces non-string input to a string', () => {
    expect(escapeIlikePattern(123)).toBe('123');
  });
});

describe('normalizeExerciseName', () => {
  it('returns the trimmed name on success', () => {
    expect(normalizeExerciseName('Bench Press')).toBe('Bench Press');
    expect(normalizeExerciseName('  Squat  ')).toBe('Squat');
  });

  it('returns null for non-strings', () => {
    expect(normalizeExerciseName(undefined)).toBeNull();
    expect(normalizeExerciseName(null)).toBeNull();
    expect(normalizeExerciseName(123)).toBeNull();
    expect(normalizeExerciseName({})).toBeNull();
  });

  it('returns null for empty or whitespace-only strings', () => {
    expect(normalizeExerciseName('')).toBeNull();
    expect(normalizeExerciseName('   ')).toBeNull();
  });

  it('returns null when the name exceeds the max length', () => {
    expect(normalizeExerciseName('a'.repeat(EXERCISE_NAME_MAX_LENGTH + 1))).toBeNull();
  });

  it('accepts a name exactly at the max length', () => {
    expect(normalizeExerciseName('a'.repeat(EXERCISE_NAME_MAX_LENGTH))).toHaveLength(EXERCISE_NAME_MAX_LENGTH);
  });
});

describe('exerciseNameErrorMessage', () => {
  it('returns a string for every rejection reason', () => {
    expect(exerciseNameErrorMessage(undefined)).toMatch(/string/);
    expect(exerciseNameErrorMessage('')).toMatch(/non-empty/);
    expect(exerciseNameErrorMessage('   ')).toMatch(/non-empty/);
    expect(exerciseNameErrorMessage('a'.repeat(EXERCISE_NAME_MAX_LENGTH + 1))).toMatch(/at most/);
  });

  it('returns null for a valid name', () => {
    expect(exerciseNameErrorMessage('Bench Press')).toBeNull();
  });
});

describe('parseLimit (progression)', () => {
  it('returns the default when missing or empty', () => {
    expect(parseLimit(null)).toBe(DEFAULT_LIMIT);
    expect(parseLimit('')).toBe(DEFAULT_LIMIT);
  });

  it('parses a valid integer in the allowed range', () => {
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('100')).toBe(100);
    expect(parseLimit(String(MAX_LIMIT))).toBe(MAX_LIMIT);
  });

  it('rejects values below the minimum', () => {
    expect(parseLimit('0')).toMatch(/between/);
  });

  it('rejects values above the maximum', () => {
    expect(parseLimit(String(MAX_LIMIT + 1))).toMatch(/between/);
  });

  it('rejects non-integer values', () => {
    expect(parseLimit('1.5')).toMatch(/between/);
    expect(parseLimit('abc')).toMatch(/between/);
  });

  it('caps the accepted range to MIN_LIMIT..MAX_LIMIT', () => {
    expect(MIN_LIMIT).toBe(1);
    expect(MAX_LIMIT).toBe(200);
  });
});
