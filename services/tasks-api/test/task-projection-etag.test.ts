import { describe, expect, it } from 'vitest';
import {
  buildListEtag,
  buildProjectionEtag,
  ifNoneMatchMatches,
  LIST_ETAG_CONTRACT_VERSION,
  PROJECTION_ETAG_CONTRACT_VERSION
} from '../src/routes/tasks/_etag.ts';

/**
 * Unit tests for the compact projection's conditional-read helper
 * (task `feb028e2`, slice 4 — AC3/AC4).
 *
 * These are pure functions: no database, no HTTP. The HTTP-level behaviour
 * (a `304` short-circuits the projection query, and a write to ANOTHER task
 * does not invalidate this task's validator) is covered by
 * `task-projection-revision.integration.test.ts`, which writes through a real
 * database; this file pins the parts that are easy to get subtly wrong —
 * validator shape and weak `If-None-Match` comparison.
 */

describe('buildProjectionEtag', () => {
  it('is a weak validator carrying the contract version and the per-task revision', () => {
    expect(buildProjectionEtag(41)).toBe('W/"tasks-projection-v1-41"');
  });

  it('renders a bigint revision without losing precision', () => {
    expect(buildProjectionEtag(9007199254740993n)).toBe('W/"tasks-projection-v1-9007199254740993"');
  });

  it('changes when the revision changes', () => {
    expect(buildProjectionEtag(41)).not.toBe(buildProjectionEtag(42));
  });

  it('carries the contract version, so a payload-shape change invalidates every validator', () => {
    expect(buildProjectionEtag(1)).toContain(PROJECTION_ETAG_CONTRACT_VERSION);
    expect(PROJECTION_ETAG_CONTRACT_VERSION).not.toBe(LIST_ETAG_CONTRACT_VERSION);
  });

  it('is scoped to the projection and never satisfies the board list validator', () => {
    // The two contracts have different payloads and different invalidation
    // rules: the list validator is global, the projection validator is per
    // task. A cross-match would let a board validator answer a task read.
    const listEtag = buildListEtag(41, 'status=open', 'policy-hash');
    expect(ifNoneMatchMatches(listEtag, buildProjectionEtag(41))).toBe(false);
    expect(ifNoneMatchMatches(buildProjectionEtag(41), listEtag)).toBe(false);
  });
});

describe('ifNoneMatchMatches against a projection validator', () => {
  const etag = buildProjectionEtag(41);

  it('matches the exact validator', () => {
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
  });

  it('matches the strong form of the same opaque tag — weak comparison, RFC 9110', () => {
    expect(ifNoneMatchMatches('"tasks-projection-v1-41"', etag)).toBe(true);
  });

  it('matches when the header carries other tags too', () => {
    expect(ifNoneMatchMatches(`W/"other", ${etag}`, etag)).toBe(true);
  });

  it('does not match a different revision', () => {
    expect(ifNoneMatchMatches(buildProjectionEtag(42), etag)).toBe(false);
  });

  it('does not match a different contract version', () => {
    expect(ifNoneMatchMatches('W/"tasks-projection-v2-41"', etag)).toBe(false);
  });

  it('treats a malformed tag as a cache miss, never a false match', () => {
    expect(ifNoneMatchMatches('not-a-tag', etag)).toBe(false);
    expect(ifNoneMatchMatches('W/"unterminated', etag)).toBe(false);
  });

  it('matches the wildcard', () => {
    expect(ifNoneMatchMatches('*', etag)).toBe(true);
  });
});
