import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authedRequest } from './helpers/auth';

// Task f597a4a3, slice 2 — contract tests for
// `GET /api/v1/tasks/:id/workflow-projection`.
//
// The four parity rules these tests exist to hold (Quinn, task comment
// e30ef0b2):
//
//   1. `attentionOwners` is an array of NAME STRINGS.
//   2. `approvals` is `mapTaskApproval` output verbatim, `revokedAt` included.
//   3. The comment facts match the client's TRIM-then-startsWith rule.
//   4. "Last" is the detail route's own order, and the two comment fields
//      are never truncated.

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskDependency: {
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn()
  },
  taskComment: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn()
  },
  taskApproval: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskTag: {
    deleteMany: vi.fn(),
    createMany: vi.fn()
  },
  tag: {
    findMany: vi.fn(),
    upsert: vi.fn()
  },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  taskListRevision: { findUnique: vi.fn() },
  taskProjectionRevision: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');
const {
  commentStartsWithPrefix,
  CLIENT_STRIP_CHARS,
  CLIENT_STRIP_CODEPOINTS
} = await import('../src/routes/tasks/_workflowProjection.ts');

const TASK_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_ID = '33333333-3333-3333-3333-333333333333';
let workflowFacts = [factsRow()];

const DELIVERY_EVIDENCE_MARKERS = [
  '[lobster-state]',
  '[implementer-prs]',
  '[rowan-prs]',
  '[feature-task-progress-checklist]',
  '[code-task-progress-checklist]',
  '[feature-task-blocked]',
  '[code-task-blocked]',
  '[qa-agent-blocked]',
  '[qa-agent-deferred]'
];

function comment(overrides: Record<string, unknown> = {}) {
  return {
    id: '22222222-2222-2222-2222-222222222222',
    taskId: TASK_ID,
    author: 'Quinn',
    body: '[tech-design] a design',
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    ...overrides
  };
}

function approval(overrides: Record<string, unknown> = {}) {
  return {
    id: '44444444-4444-4444-4444-444444444444',
    taskId: TASK_ID,
    type: 'accepted',
    owner: 'Tom',
    state: 'approved',
    approvedAt: new Date('2026-12-10T00:00:00.000Z'),
    revokedAt: new Date('2026-12-11T00:00:00.000Z'),
    note: null,
    verifiedPrNumber: null,
    verifiedPrHeadSha: null,
    verifiedAcSectionDigest: null,
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    ...overrides
  };
}

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_ID,
    title: 'Reduce Tasks/Neon egress',
    description: 'a description',
    status: 'doing',
    statusChangedAt: new Date('2026-12-10T00:00:00.000Z'),
    priority: 'urgent',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    specChecksum: null,
    taskType: 'code',
    workflowHandoffRoleId: null,
    workflowHandoffGate: null,
    workflowHandoffReason: null,
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    tags: [],
    dependencies: [],
    comments: [],
    approvals: [],
    attentionOwners: [],
    ...overrides
  };
}

/** Emulate `deliveryEvidenceCommentWhere()` — the list route's bounded filter. */
function markerComments(comments: ReturnType<typeof comment>[]) {
  return comments.filter((row) =>
    DELIVERY_EVIDENCE_MARKERS.some((marker) => String(row.body).includes(marker))
  );
}

function factsRow(overrides: Record<string, unknown> = {}) {
  return {
    hasTechDesign: false,
    hasTechDesignWaiver: false,
    deliveryId: null,
    deliveryBody: null,
    deliveryAuthor: null,
    deliveryCreatedAt: null,
    deliveryUpdatedAt: null,
    progressId: null,
    progressBody: null,
    progressAuthor: null,
    progressCreatedAt: null,
    progressUpdatedAt: null,
    ...overrides
  };
}

describe('workflow projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback) => callback(prismaMock));
    workflowFacts = [factsRow()];
    prismaMock.$queryRaw.mockImplementation(async (query) => {
      const sql = String(query.sql ?? query.text ?? '');
      if (sql.includes('delivery_evidence_blocks_qa')) {
        return [{ taskId: TASK_ID, blocksQa: false }];
      }
      if (sql.includes('AS "hasTechDesignWaiver"')) {
        return [{
          taskId: TASK_ID,
          hasTechDesignWaiver: workflowFacts[0]?.hasTechDesignWaiver === true
        }];
      }
      return workflowFacts;
    });
    // Task feb028e2, slice 4: the compact read is conditional on the durable
    // PER-TASK revision. A task that exists has a revision row.
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({
      taskId: TASK_ID,
      revision: 1n,
      updatedAt: new Date('2026-12-18T00:00:00.000Z')
    });
  });

  it('404s for a task that does not exist', async () => {
    prismaMock.task.findFirst.mockResolvedValue(null);
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${OTHER_ID}/workflow-projection`
    );
    expect(response.status).toBe(404);
  });

  it('400s for a malformed task id', async () => {
    const response = await authedRequest(createApp()).get('/api/v1/tasks/not-a-uuid/workflow-projection');
    expect(response.status).toBe(400);
  });

  it('returns attentionOwners as name strings, not objects (rule 1)', async () => {
    prismaMock.task.findFirst.mockResolvedValue(
      task({
        attentionOwners: [
          {
            id: '55555555-5555-5555-5555-555555555555',
            taskId: TASK_ID,
            owner: 'Tom',
            addedBy: 'Quinn',
            note: null,
            position: 0,
            createdAt: new Date('2026-12-10T00:00:00.000Z')
          }
        ]
      })
    );
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    expect(response.body.data.attentionOwners).toEqual(['Tom']);
    for (const owner of response.body.data.attentionOwners) {
      expect(typeof owner).toBe('string');
    }
  });

  it('returns approvals verbatim, revokedAt included (rule 2)', async () => {
    const row = approval();
    prismaMock.task.findFirst.mockResolvedValue(task({ approvals: [row] }));
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    const projected = response.body.data.approvals[0];
    expect(projected.revokedAt).toBe(row.revokedAt.toISOString());
    expect(projected.state).toBe('approved');
    // A revoked approval must not be able to read as "not revoked".
    expect('revokedAt' in projected).toBe(true);
  });

  it('derives the same workflowGates as the detail route (rule: gate parity)', async () => {
    const comments = [
      comment({
        id: 'c0000001-0000-0000-0000-000000000001',
        body: '[lobster-state]\n```json\n{"failureFingerprint":"abc123"}\n```',
        createdAt: new Date('2026-12-10T01:00:00.000Z')
      }),
      comment({
        id: 'c0000002-0000-0000-0000-000000000002',
        body: '[code-task-progress-checklist] - not done',
        createdAt: new Date('2026-12-10T02:00:00.000Z')
      }),
      comment({
        id: 'c0000003-0000-0000-0000-000000000003',
        body: 'unrelated chatter, no marker here',
        createdAt: new Date('2026-12-10T03:00:00.000Z')
      })
    ];
    // The detail route loads the WHOLE thread; the projection loads only the
    // marker comments. The gates must come out identical.
    prismaMock.task.findFirst
      .mockResolvedValueOnce(task({ comments }))
      .mockResolvedValueOnce(task({ comments: markerComments(comments) }));

    const app = createApp();
    const detail = await authedRequest(app).get(`/api/v1/tasks/${TASK_ID}`);
    const projection = await authedRequest(app).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(detail.status).toBe(200);
    expect(projection.status).toBe(200);
    expect(projection.body.data.workflowGates).toEqual(detail.body.data.workflowGates);
    expect(projection.body.data.approvals).toEqual(detail.body.data.approvals);
    expect(projection.body.data.attentionOwners).toEqual(detail.body.data.attentionOwners);
  });

  it('carries the spec fields the detail route returns (rule: spec-field parity)', async () => {
    // Task feb028e2, slice 1. The projection is the compact read the
    // automation fleet is meant to migrate onto, and the spec-reading gates
    // read `description` — so the projection has to carry it, or migrating a
    // reader onto the compact route alone blinds it.
    //
    // Parity, not just presence: the compact read must return the SAME
    // value the detail route returns, or a reader that trusts the compact
    // read acts on a different task than the board shows.
    prismaMock.task.findFirst.mockResolvedValue(
      task({ description: 'spec-bearing description', specChecksum: 'abc123def456' })
    );

    const app = createApp();
    const detail = await authedRequest(app).get(`/api/v1/tasks/${TASK_ID}`);
    const projection = await authedRequest(app).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(detail.status).toBe(200);
    expect(projection.status).toBe(200);
    expect(projection.body.data.description).toBe(detail.body.data.description);
    expect(projection.body.data.specChecksum).toBe(detail.body.data.specChecksum);
    // The parity above could hold trivially if both sides were empty.
    expect(projection.body.data.description).toBe('spec-bearing description');
    expect(projection.body.data.specChecksum).toBe('abc123def456');
  });

  it('reports a null specChecksum the way the detail route does', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task({ specChecksum: null }));
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    expect(response.body.data.specChecksum).toBeNull();
    expect('specChecksum' in response.body.data).toBe(true);
  });

  it('exposes the comment facts in place of the thread', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    workflowFacts = [
      factsRow({
        hasTechDesign: true,
        hasTechDesignWaiver: false,
        deliveryId: 'c0000009-0000-0000-0000-000000000009',
        deliveryBody: '[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1202',
        deliveryAuthor: 'Rowan',
        deliveryCreatedAt: new Date('2026-12-11T00:00:00.000Z'),
        deliveryUpdatedAt: new Date('2026-12-11T00:00:00.000Z'),
        progressId: 'c0000008-0000-0000-0000-000000000008',
        progressBody: '[code-task-progress-checklist] AC1 done',
        progressAuthor: 'Rowan',
        progressCreatedAt: new Date('2026-12-11T01:00:00.000Z'),
        progressUpdatedAt: new Date('2026-12-11T01:00:00.000Z')
      })
    ];
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    const data = response.body.data;
    expect(data.hasTechDesign).toBe(true);
    expect(data.hasTechDesignWaiver).toBe(false);
    expect(data.hasDeliveryMarker).toBe(true);
    // Slice 3(c): the comment BODY does not cross the wire. The facts do.
    expect(data.latestDeliveryComment.text).toBeUndefined();
    expect(data.latestProgressComment.text).toBeUndefined();
    expect(data.latestDeliveryComment.body).toBeUndefined();
    expect(data.latestProgressComment.body).toBeUndefined();
    // The URL is the fact the queue acts on.
    expect(data.latestDeliveryComment.deliveryUrls).toEqual([
      'https://github.com/Stoffer-Industries/sindustries/pull/1202'
    ]);
    // The prose itself is nowhere in the payload — not as a value and not
    // as a substring of a value.
    expect(JSON.stringify(data)).not.toContain('AC1 done');
    expect(JSON.stringify(data)).not.toContain('[implementer-prs] https://github.com');
    // The thread itself never crosses the wire.
    expect(data.comments).toBeUndefined();
  });

  it('reports no delivery marker when there is no delivery comment', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    const data = response.body.data;
    expect(data.hasTechDesign).toBe(false);
    expect(data.hasTechDesignWaiver).toBe(false);
    expect(data.hasDeliveryMarker).toBe(false);
    expect(data.latestDeliveryComment).toBeNull();
    expect(data.latestProgressComment).toBeNull();
  });

  it('matches the client trim-then-startsWith rule (rule 3)', () => {
    // Merely CONTAINING the marker must not match.
    expect(commentStartsWithPrefix('please see [tech-design] above', '[tech-design]')).toBe(false);
    // Starting with whitespace then the marker MUST match — the client's
    // `_comment_texts` strips before matching.
    expect(commentStartsWithPrefix('  \n\t[tech-design] a design', '[tech-design]')).toBe(true);
    expect(commentStartsWithPrefix('[tech-design] a design', '[tech-design]')).toBe(true);
    // A different marker must not match.
    expect(commentStartsWithPrefix('[tech-design-not-required] waived', '[tech-design]')).toBe(false);
  });

  it('strips exactly the client set (review 6309288329)', () => {
    // The reported defect: PostgreSQL E-strings have no `\v` escape, so the
    // old `E' \t\n\r\v\f'` set stripped the LETTER 'v' and left the vertical
    // tab in place. A literal 'v' before the marker must NOT match, and a
    // vertical tab before it MUST.
    expect(commentStartsWithPrefix('v[tech-design] plan', '[tech-design]')).toBe(false);
    expect(commentStartsWithPrefix('\u000b[tech-design] plan', '[tech-design]')).toBe(true);
    // The ASCII separators Python's `str.strip()` removes and JavaScript's
    // `trim()` does NOT: U+001C-U+001F and NEL.
    expect(commentStartsWithPrefix('\u001c[tech-design] plan', '[tech-design]')).toBe(true);
    expect(commentStartsWithPrefix('\u001f[tech-design] plan', '[tech-design]')).toBe(true);
    expect(commentStartsWithPrefix('\u0085[tech-design] plan', '[tech-design]')).toBe(true);
    // The Unicode space separators Python's `str.strip()` removes.
    expect(commentStartsWithPrefix('\u00a0[tech-design] plan', '[tech-design]')).toBe(true);
    expect(commentStartsWithPrefix('\u3000[tech-design] plan', '[tech-design]')).toBe(true);
    expect(commentStartsWithPrefix('\u202f[tech-design] plan', '[tech-design]')).toBe(true);
    // U+FEFF (BOM) is NOT whitespace for Python 3 — `String.trim()` would
    // strip it, so this is the case that pins the set to Python's rule
    // rather than JavaScript's.
    expect(commentStartsWithPrefix('\ufeff[tech-design] plan', '[tech-design]')).toBe(false);
    // The marker must still be at the START after trimming: a body that
    // merely contains the marker stays a non-match.
    expect(commentStartsWithPrefix('see \u000b[tech-design] above', '[tech-design]')).toBe(false);
  });

  it('pins the client whitespace set to Python str.strip() semantics', () => {
    // The set is the contract. It is pinned here so a future edit cannot
    // silently narrow it (or widen it into JavaScript's `trim()`).
    expect([...CLIENT_STRIP_CODEPOINTS]).toEqual([
      0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x001c, 0x001d, 0x001e, 0x001f, 0x0020, 0x0085,
      0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
      0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000
    ]);
    expect([...CLIENT_STRIP_CHARS].map((char) => char.codePointAt(0))).toEqual([
      ...CLIENT_STRIP_CODEPOINTS
    ]);
    // JavaScript's `trim()` set is not the client's set: it strips U+FEFF and
    // keeps U+001C-U+001F / U+0085.
    expect(CLIENT_STRIP_CODEPOINTS).not.toContain(0xfeff);
  });

  it('derives the facts with a trim-then-startsWith SQL predicate', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    await authedRequest(createApp()).get(`/api/v1/tasks/${TASK_ID}/workflow-projection`);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(3);
    const query = prismaMock.$queryRaw.mock.calls.map((call) => call[0]).find((candidate) => {
      const sql = String(candidate.sql ?? candidate.text ?? '');
      return !sql.includes('delivery_evidence_blocks_qa')
        && !sql.includes('AS "hasTechDesignWaiver"');
    });
    const sql = String(query.sql ?? query.text ?? '');
    expect(sql).toContain('starts_with(btrim(c."body"');
    expect(sql).toContain('ORDER BY c."createdAt" DESC, c."id" DESC');
    expect(sql).toContain('LIMIT 1');
    // The booleans are EXISTS probes, not a thread load.
    expect(sql).toContain('EXISTS (');
    // The trim character set is rendered from the same list the JS reference
    // strips with, so the SQL cannot drift from the client's rule. The old
    // E-string set is gone — it stripped the LETTER 'v' (PostgreSQL E-strings
    // have no '\v' escape) and could not spell the Unicode spaces at all.
    for (const codePoint of CLIENT_STRIP_CODEPOINTS) {
      expect(sql).toContain(`chr(${codePoint})`);
    }
    expect(sql).not.toContain("E'");
    const values = (query.values ?? []).map((value) => String(value));
    for (const prefix of [
      '[tech-design]',
      '[implementer-prs]',
      '[rowan-prs]',
      '[feature-task-progress-checklist]',
      '[code-task-progress-checklist]'
    ]) {
      expect(values).toContain(prefix);
    }
  });

  it('keeps the payload small even for a long thread (size test)', async () => {
    const comments = Array.from({ length: 500 }, (_, index) =>
      comment({
        id: `c${String(index).padStart(8, '0')}-0000-0000-0000-000000000000`,
        body: `[implementer-prs] https://example.invalid/pr/${index}`,
        createdAt: new Date('2026-12-10T00:00:00.000Z')
      })
    );
    prismaMock.task.findFirst.mockResolvedValue(task({ comments }));
    workflowFacts = [
      factsRow({
        hasTechDesign: true,
        deliveryId: comments[499].id,
        deliveryBody: comments[499].body,
        deliveryAuthor: 'Rowan',
        deliveryCreatedAt: comments[499].createdAt,
        deliveryUpdatedAt: comments[499].updatedAt,
        progressId: comments[498].id,
        progressBody: comments[498].body,
        progressAuthor: 'Rowan',
        progressCreatedAt: comments[498].createdAt,
        progressUpdatedAt: comments[498].updatedAt
      })
    ];
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body.data).length).toBeLessThan(16 * 1024);
  });

  // Task feb028e2, slice 4 — conditional reads on the compact route (AC3/AC4).
  //
  // The route reads the durable PER-TASK revision first: a matching
  // `If-None-Match` answers `304` without running the projection query at
  // all. The real trigger behaviour (which writes advance which task's
  // revision) is covered by `task-projection-revision.integration.test.ts`
  // against a real database; this block pins the route's own contract.
  it('answers 304 without running the projection query when the validator matches', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    const first = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(first.status).toBe(200);
    const etag = first.headers.etag;
    expect(etag).toMatch(/^W\/"tasks-projection-v1-1-[0-9a-f]{16}-[0-9a-f]{16}"$/);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(first.headers.vary).toContain('Authorization');

    prismaMock.task.findFirst.mockClear();
    prismaMock.$queryRaw.mockClear();

    const second = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}/workflow-projection`)
      .set('If-None-Match', etag);
    expect(second.status).toBe(304);
    expect(second.headers.etag).toBe(etag);
    expect(second.body).toEqual({});
    // The projection query never ran — only the revision row was read.
    expect(prismaMock.task.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('treats an unknown or malformed validator as a cache miss', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    const unknown = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}/workflow-projection`)
      .set('If-None-Match', 'W/"tasks-projection-v1-999"');
    expect(unknown.status).toBe(200);

    const malformed = await authedRequest(createApp())
      .get(`/api/v1/tasks/${TASK_ID}/workflow-projection`)
      .set('If-None-Match', 'not-a-tag');
    expect(malformed.status).toBe(200);
  });

  it('fails loudly when the task exists but its revision row does not', async () => {
    // A missing revision row for a task that IS there is a deploy defect —
    // the migration was not applied — not a cache miss. Answering without a
    // validator would let a client hold a stale read forever.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      prismaMock.taskProjectionRevision.findUnique.mockResolvedValue(null);
      prismaMock.task.findUnique.mockResolvedValue({ id: TASK_ID });
      const response = await authedRequest(createApp()).get(
        `/api/v1/tasks/${TASK_ID}/workflow-projection`
      );
      expect(response.status).toBe(500);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('404s when neither the task nor a revision row exists', async () => {
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue(null);
    prismaMock.task.findUnique.mockResolvedValue(null);
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${OTHER_ID}/workflow-projection`
    );
    expect(response.status).toBe(404);
  });
});
