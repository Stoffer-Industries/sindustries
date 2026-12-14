import { describe, expect, it } from 'vitest';
import {
  buildListEtag,
  ifNoneMatchMatches,
  listQueryKeyHash,
  LIST_ETAG_CONTRACT_VERSION,
  normalizeListQueryKey,
  type ListQueryKeyParts
} from '../src/routes/tasks/_etag.ts';

/**
 * Unit tests for the conditional-read helpers of the Tasks list endpoint
 * (task `f597a4a3`, AC3).
 *
 * These are pure functions: no database, no HTTP. The HTTP-level behaviour
 * (a `304` short-circuits the list query) is covered by the route tests that
 * wire these helpers in; this file pins the parts that are easy to get
 * subtly wrong — query-key normalisation, validator shape, and weak
 * `If-None-Match` comparison.
 */

const baseQuery: ListQueryKeyParts = {
  status: ['open', 'doing'],
  priority: 'high',
  assignee: 'Rowan',
  taskType: 'code',
  tag: 'platform',
  q: 'egress',
  dueBefore: '2026-12-31',
  dueAfter: '2026-01-01',
  blocked: 'false',
  includeArchived: 'true',
  limit: 100,
  cursor: 'abc',
  sort: 'priority',
  workflowGateOwner: 'Quinn',
  attentionOwner: 'Ash'
};

describe('normalizeListQueryKey', () => {
  it('is stable for the same query', () => {
    expect(normalizeListQueryKey(baseQuery)).toBe(normalizeListQueryKey({ ...baseQuery }));
  });

  it('ignores the order of the status filter', () => {
    const a = normalizeListQueryKey({ ...baseQuery, status: ['open', 'doing'] });
    const b = normalizeListQueryKey({ ...baseQuery, status: ['doing', 'open'] });
    expect(a).toBe(b);
  });

  it('changes when any filter changes', () => {
    const key = normalizeListQueryKey(baseQuery);
    const variants: ListQueryKeyParts[] = [
      { ...baseQuery, priority: 'low' },
      { ...baseQuery, assignee: 'Ash' },
      { ...baseQuery, taskType: 'feature' },
      { ...baseQuery, tag: 'other' },
      { ...baseQuery, q: 'different' },
      { ...baseQuery, dueBefore: '2027-01-01' },
      { ...baseQuery, dueAfter: '2026-02-01' },
      { ...baseQuery, blocked: 'true' },
      { ...baseQuery, includeArchived: 'false' },
      { ...baseQuery, limit: 50 },
      { ...baseQuery, cursor: 'xyz' },
      { ...baseQuery, sort: 'createdAt' },
      { ...baseQuery, workflowGateOwner: 'Ash' },
      { ...baseQuery, attentionOwner: 'Quinn' },
      { ...baseQuery, status: ['open'] }
    ];
    for (const variant of variants) {
      expect(normalizeListQueryKey(variant)).not.toBe(key);
    }
  });

  it('treats an absent filter and an empty filter as the same request', () => {
    const withNull = normalizeListQueryKey({ ...baseQuery, priority: null });
    const withEmpty = normalizeListQueryKey({ ...baseQuery, priority: '' });
    expect(withNull).toBe(withEmpty);
  });
});

describe('buildListEtag', () => {
  it('is a weak validator carrying the contract version and the revision', () => {
    const etag = buildListEtag(42n, normalizeListQueryKey(baseQuery));
    expect(etag.startsWith('W/"')).toBe(true);
    expect(etag).toContain(LIST_ETAG_CONTRACT_VERSION);
    expect(etag).toContain('42');
    expect(etag.endsWith('"')).toBe(true);
  });

  it('changes when the revision changes', () => {
    const key = normalizeListQueryKey(baseQuery);
    expect(buildListEtag(1n, key)).not.toBe(buildListEtag(2n, key));
  });

  it('changes when the query changes', () => {
    expect(buildListEtag(1n, normalizeListQueryKey(baseQuery))).not.toBe(
      buildListEtag(1n, normalizeListQueryKey({ ...baseQuery, limit: 10 }))
    );
  });

  it('changes when a non-database representation input changes', () => {
    const key = normalizeListQueryKey(baseQuery);
    expect(buildListEtag(1n, key, 'policy-a')).not.toBe(buildListEtag(1n, key, 'policy-b'));
  });

  it('carries no task data', () => {
    const etag = buildListEtag(7n, normalizeListQueryKey({ ...baseQuery, q: 'secret-title-text' }));
    expect(etag).not.toContain('secret-title-text');
    expect(etag).not.toContain('Rowan');
  });
});

describe('listQueryKeyHash', () => {
  it('is a short stable hex digest', () => {
    const hash = listQueryKeyHash('status=open&limit=100');
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(listQueryKeyHash('status=open&limit=100')).toBe(hash);
    expect(listQueryKeyHash('status=open&limit=101')).not.toBe(hash);
  });
});

describe('ifNoneMatchMatches', () => {
  const etag = buildListEtag(3n, normalizeListQueryKey(baseQuery));

  it('matches the exact validator', () => {
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
  });

  it('matches under weak comparison (W/ prefix ignored)', () => {
    const strong = etag.replace(/^W\//, '');
    expect(ifNoneMatchMatches(strong, etag)).toBe(true);
    expect(ifNoneMatchMatches(etag, strong)).toBe(true);
  });

  it('matches when the validator is one of several', () => {
    expect(ifNoneMatchMatches(`"other-tag", ${etag}`, etag)).toBe(true);
  });

  it('matches a quoted tag that contains a comma', () => {
    const commaTag = 'W/"tasks-summary-v1-3-a,b"';
    expect(ifNoneMatchMatches(commaTag, commaTag)).toBe(true);
    expect(ifNoneMatchMatches(`"x,y", ${commaTag}`, commaTag)).toBe(true);
    expect(ifNoneMatchMatches(`"x,y"`, commaTag)).toBe(false);
  });

  it('matches the wildcard', () => {
    expect(ifNoneMatchMatches('*', etag)).toBe(true);
  });

  it('does not match an unrelated validator', () => {
    expect(ifNoneMatchMatches('W/"tasks-summary-v1-4-deadbeefdeadbeef"', etag)).toBe(false);
  });

  it('does not match a malformed or missing header', () => {
    expect(ifNoneMatchMatches(undefined, etag)).toBe(false);
    expect(ifNoneMatchMatches(null, etag)).toBe(false);
    expect(ifNoneMatchMatches('', etag)).toBe(false);
    expect(ifNoneMatchMatches('   ', etag)).toBe(false);
  });
});
