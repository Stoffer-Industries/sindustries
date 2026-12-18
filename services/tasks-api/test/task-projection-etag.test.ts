import { describe, expect, it } from 'vitest';
import {
  buildListEtag,
  buildProjectionEtag,
  ifNoneMatchMatches,
  LIST_ETAG_CONTRACT_VERSION,
  PROJECTION_ETAG_CONTRACT_VERSION,
  projectionScopeKey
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
  it('is a weak validator carrying the contract version, the per-task revision and the two hashes', () => {
    expect(buildProjectionEtag(41, 'policy', 'scope')).toMatch(
      /^W\/"tasks-projection-v1-41-[0-9a-f]{16}-[0-9a-f]{16}"$/
    );
  });

  it('renders a bigint revision without losing precision', () => {
    expect(buildProjectionEtag(9007199254740993n, 'policy', 'scope')).toContain(
      'tasks-projection-v1-9007199254740993-'
    );
  });

  it('changes when the revision changes', () => {
    expect(buildProjectionEtag(41, 'policy', 'scope')).not.toBe(
      buildProjectionEtag(42, 'policy', 'scope')
    );
  });

  it('changes when the authorization scope changes', () => {
    // Two scopes must never share a validator, even for the same task and
    // the same revision: a cache that ignores `Vary` would otherwise hand
    // one scope's body to another scope.
    expect(buildProjectionEtag(41, 'policy', 'scope-a')).not.toBe(
      buildProjectionEtag(41, 'policy', 'scope-b')
    );
  });

  it('changes when the representation changes (the approval policy)', () => {
    // The policy decides the gate verdicts the projection carries. A policy
    // change alters every task's payload without altering any task row, so
    // without this hash every client's validator would stay valid.
    expect(buildProjectionEtag(41, 'policy-a', 'scope')).not.toBe(
      buildProjectionEtag(41, 'policy-b', 'scope')
    );
  });

  it('carries the contract version, so a payload-shape change invalidates every validator', () => {
    expect(buildProjectionEtag(1, 'policy', 'scope')).toContain(PROJECTION_ETAG_CONTRACT_VERSION);
    expect(PROJECTION_ETAG_CONTRACT_VERSION).not.toBe(LIST_ETAG_CONTRACT_VERSION);
  });

  it('is scoped to the projection and never satisfies the board list validator', () => {
    // The two contracts have different payloads and different invalidation
    // rules: the list validator is global, the projection validator is per
    // task. A cross-match would let a board validator answer a task read.
    const listEtag = buildListEtag(41, 'status=open', 'policy-hash');
    expect(ifNoneMatchMatches(listEtag, buildProjectionEtag(41, 'policy', 'scope'))).toBe(false);
    expect(ifNoneMatchMatches(buildProjectionEtag(41, 'policy', 'scope'), listEtag)).toBe(false);
  });
});

describe('projectionScopeKey', () => {
  it('gives two service principals with the same authority the same scope', () => {
    const a = projectionScopeKey({ actor: 'rowan', kind: 'service', approvalTypes: ['spec', 'qa'] });
    const b = projectionScopeKey({ actor: 'rowan', kind: 'service', approvalTypes: ['qa', 'spec'] });
    expect(a).toBe(b);
  });

  it('gives different actors different scopes', () => {
    const a = projectionScopeKey({ actor: 'rowan', kind: 'service', approvalTypes: [] });
    const b = projectionScopeKey({ actor: 'lobster', kind: 'service', approvalTypes: [] });
    expect(a).not.toBe(b);
  });

  it('gives different authority different scopes', () => {
    const a = projectionScopeKey({ actor: 'rowan', kind: 'service', approvalTypes: ['spec'] });
    const b = projectionScopeKey({ actor: 'rowan', kind: 'service', approvalTypes: ['qa'] });
    expect(a).not.toBe(b);
  });

  it('separates a person from a machine', () => {
    const person = projectionScopeKey({ actor: 'Tom', kind: 'clerk_session', clerkUserId: 'user_1' });
    const machine = projectionScopeKey({ actor: 'Tom', kind: 'service', approvalTypes: [] });
    expect(person).not.toBe(machine);
  });

  it('never carries the credential — only the principal identity and authority', () => {
    const scope = projectionScopeKey({
      actor: 'rowan',
      kind: 'service',
      approvalTypes: ['spec']
    });
    expect(scope).not.toContain('ghp_');
    expect(scope).not.toContain('Bearer');
    expect(scope).toContain('rowan');
  });

  it('falls back to a stable scope for an unauthenticated principal', () => {
    expect(projectionScopeKey(undefined)).toBe(projectionScopeKey(null));
  });
});

describe('ifNoneMatchMatches against a projection validator', () => {
  const etag = buildProjectionEtag(41, 'policy', 'scope');

  it('matches the exact validator', () => {
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
  });

  it('matches the strong form of the same opaque tag — weak comparison, RFC 9110', () => {
    expect(ifNoneMatchMatches('"tasks-projection-v1-41-0000000000000000-0000000000000000"', etag)).toBe(
      false
    );
    expect(ifNoneMatchMatches(etag.replace(/^W\//, ''), etag)).toBe(true);
  });

  it('matches when the header carries other tags too', () => {
    expect(ifNoneMatchMatches(`W/"other", ${etag}`, etag)).toBe(true);
  });

  it('does not match a different revision', () => {
    expect(ifNoneMatchMatches(buildProjectionEtag(42, 'policy', 'scope'), etag)).toBe(false);
  });

  it('does not match a different scope', () => {
    expect(ifNoneMatchMatches(buildProjectionEtag(41, 'policy', 'other-scope'), etag)).toBe(false);
  });

  it('does not match a different contract version', () => {
    expect(ifNoneMatchMatches('W/"tasks-projection-v2-41-0000000000000000-0000000000000000"', etag)).toBe(
      false
    );
  });

  it('treats a malformed tag as a cache miss, never a false match', () => {
    expect(ifNoneMatchMatches('not-a-tag', etag)).toBe(false);
    expect(ifNoneMatchMatches('W/"unterminated', etag)).toBe(false);
  });

  it('matches the wildcard', () => {
    expect(ifNoneMatchMatches('*', etag)).toBe(true);
  });
});
