import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authedRequest } from './helpers/auth';
import type { WorkflowFactsClient } from '../src/routes/tasks/_workflowProjection.ts';

// Task feb028e2, slices 3a and 3c — the compact projection's STRUCTURED facts.
//
// Slice 3c removes the comment bodies from the projection. That is only safe
// if every fact a reader reads out of a body is already a field:
//   - the delivery gate reads the URLS out of the delivery body
//     (`agent_task_queue.py:286 _delivery_urls`), and the linked-PR set it
//     builds from them (`:1435`) decides which PRs the queue hydrates.
//     A marker class is NOT a URL.
//   - the tech-design reader reads the tagged VALUE out of the tech-design
//     body (`pending_tech_design_approvals.py:104 tagged_values`). The
//     projection carried only the BOOLEAN, which cannot print a link.
//
// So the server now ships `kind`, `markerClass`, `deliveryUrls` and
// `techDesignRef`. Slice 3a was ADDITIVE (the body still shipped, and the
// client still read it); the client switched over in slice 3b; slice 3c
// REMOVES the body, so the projection now carries facts only.
//
// The URL rule and the tagged-value rule moved from the client to the
// server, which is a rule that can drift. The same expectation table is in
// `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py`, which
// pins the CLIENT's copies — so a change to one implementation that the
// other does not follow fails a test on the side that moved.

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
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
  extractDeliveryUrls,
  markerClassFor,
  reportsMissingDelivery,
  taggedUrl,
  taggedValue,
  loadWorkflowFacts,
  DELIVERY_TAGS,
  PROGRESS_TAGS,
  TECH_DESIGN_TAG
} = await import('../src/routes/tasks/_workflowProjection.ts');

const TASK_ID = '11111111-1111-1111-1111-111111111111';

// The expectation table. The SAME cases, with the SAME expectations, are in
// `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py`.
const URL_CASES: Array<[string, string[]]> = [
  [
    '[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1202',
    ['https://github.com/Stoffer-Industries/sindustries/pull/1202']
  ],
  [
    '[implementer-prs] https://example.test/pull/1 and https://example.test/pull/2',
    ['https://example.test/pull/1', 'https://example.test/pull/2']
  ],
  ['[implementer-prs] https://example.test/pull/1.', ['https://example.test/pull/1']],
  ['[implementer-prs] (https://example.test/pull/1)', ['https://example.test/pull/1']],
  [
    '[implementer-prs] https://example.test/pull/1 https://example.test/pull/1',
    ['https://example.test/pull/1']
  ],
  ['[implementer-prs] no link here', []],
  ['[implementer-prs] ftp://example.test/pull/1', []],
  ['[implementer-prs] https://example.test/pull/1)', ['https://example.test/pull/1']]
];

const TECH_DESIGN_CASES: Array<[string, string | null]> = [
  [
    '[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md',
    'https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md'
  ],
  ['   [tech-design]   https://example.test/design.md   ', 'https://example.test/design.md'],
  ['please see [tech-design] above', null],
  ['[tech-design]', null],
  // Whitespace BEFORE the tag, and nothing after it. The remainder must be
  // sliced from the TRIMMED body: the SQL filter that picks the tagged
  // comment (the oldest one whose remainder is non-empty) used to slice the
  // RAW body, so this comment's remainder read as "n]" — non-empty — and it
  // shadowed a later, valid `[tech-design]` comment. The rule this case
  // pins is the predicate that filter implements.
  ['   [tech-design]', null],
  ['[tech-design-not-required] because it is a chore', null]
];

// The checklist rule the client's classifier reads out of the progress
// comment's body today: a case-insensitive substring test. The server ships
// the same fact (`reportsMissingDelivery`) so the body can go (slice 3b).
const TECH_DESIGN_URL_CASES: Array<[string, string | null]> = [
  [
    '[tech-design] https://example.test/design.md Full design rationale follows here.',
    'https://example.test/design.md'
  ],
  ['[tech-design] Full design rationale with no URL.', null],
  ['please see [tech-design] https://example.test/design.md', null],
  ['[tech-design]', null]
];

const MISSING_DELIVERY_CASES: Array<[string, boolean]> = [
  ['[code-task-progress-checklist]\n- missing `[implementer-prs]`\n', true],
  ['[code-task-progress-checklist]\n- missing `[rowan-prs]`\n', false],
  ['[code-task-progress-checklist]\n- all steps done\n', false],
  ['[code-task-progress-checklist]\n- MISSING `[implementer-prs]`\n', true],
  ['the checklist says Missing `[implementer-prs]` today', true],
  ['', false]
];

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_ID,
    title: 'Compact task reads',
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

function factsRow(overrides: Record<string, unknown> = {}) {
  return {
    hasTechDesign: false,
    hasTechDesignWaiver: false,
    techDesignBody: null,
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

let workflowFacts = [factsRow()];

describe('compact projection facts (slices 3a and 3c)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback) => callback(prismaMock));
    workflowFacts = [factsRow()];
    prismaMock.$queryRaw.mockImplementation(async (query) => {
      const sql = String(query.sql ?? query.text ?? '');
      if (sql.includes('delivery_evidence_blocks_qa')) {
        return [{ taskId: '11111111-1111-1111-1111-111111111111', blocksQa: false }];
      }
      if (sql.includes('AS "hasTechDesignWaiver"')) {
        return [{
          taskId: '11111111-1111-1111-1111-111111111111',
          hasTechDesignWaiver: workflowFacts[0]?.hasTechDesignWaiver === true
        }];
      }
      return workflowFacts;
    });
    // Task feb028e2, slice 4: the compact read is conditional on the durable
    // PER-TASK revision. A task that exists has a revision row.
    prismaMock.taskProjectionRevision.findUnique.mockResolvedValue({
      taskId: '11111111-1111-1111-1111-111111111111',
      revision: 1n,
      updatedAt: new Date('2026-12-18T00:00:00.000Z')
    });
  });

  it('extracts delivery URLs exactly as the client does', () => {
    for (const [body, expected] of URL_CASES) {
      expect(extractDeliveryUrls(body), body).toEqual(expected);
    }
  });

  it('extracts no URLs from a body that carries none', () => {
    expect(extractDeliveryUrls(null)).toEqual([]);
    expect(extractDeliveryUrls(undefined)).toEqual([]);
    expect(extractDeliveryUrls('')).toEqual([]);
    expect(extractDeliveryUrls('no link here')).toEqual([]);
  });

  it('reads the marker class of a comment', () => {
    expect(markerClassFor('[implementer-prs] https://x/pull/1', DELIVERY_TAGS)).toBe(
      '[implementer-prs]'
    );
    expect(markerClassFor('  [rowan-prs] https://x/pull/1', DELIVERY_TAGS)).toBe('[rowan-prs]');
    expect(markerClassFor('[code-task-progress-checklist] - not done', PROGRESS_TAGS)).toBe(
      '[code-task-progress-checklist]'
    );
    // A comment that merely mentions the marker carries no marker class.
    expect(markerClassFor('please see [implementer-prs] above', DELIVERY_TAGS)).toBeNull();
    expect(markerClassFor(null, DELIVERY_TAGS)).toBeNull();
  });

  it('reads the tagged value exactly as the client does', () => {
    for (const [body, expected] of TECH_DESIGN_CASES) {
      expect(taggedValue(body, TECH_DESIGN_TAG), body).toBe(expected);
    }
  });

  it('ships only the tagged URL, never its surrounding prose', () => {
    for (const [body, expected] of TECH_DESIGN_URL_CASES) {
      expect(taggedUrl(body, TECH_DESIGN_TAG), body).toBe(expected);
    }
  });

  it('slices the tagged remainder from the TRIMMED body, not the raw one', async () => {
    // The SQL filter that picks the tech-design comment must compute the
    // remainder the way `taggedValue` does — from the TRIMMED body. Slicing
    // the raw body makes a comment with whitespace before the tag look
    // non-empty, and it then shadows a later, valid comment.
    workflowFacts = [];
    await loadWorkflowFacts(TASK_ID, prismaMock as unknown as WorkflowFactsClient);
    const query = prismaMock.$queryRaw.mock.calls[0]?.[0] as { text: string };
    expect(query.text).toContain('substr(btrim(c."body"');
    expect(query.text).not.toContain('substr(c."body"');
  });

  it('reports the missing-delivery verdict exactly as the client does', () => {
    for (const [body, expected] of MISSING_DELIVERY_CASES) {
      expect(reportsMissingDelivery(body), body).toBe(expected);
    }
    expect(reportsMissingDelivery(null)).toBe(false);
    expect(reportsMissingDelivery(undefined)).toBe(false);
  });

  it('ships the facts the reader needs and no comment body', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    workflowFacts = [
      factsRow({
        hasTechDesign: true,
        techDesignBody:
          '[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md prose that must not cross the wire',
        deliveryId: 'c0000009-0000-0000-0000-000000000009',
        deliveryBody:
          '[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1202',
        deliveryAuthor: 'Rowan',
        deliveryCreatedAt: new Date('2026-12-11T00:00:00.000Z'),
        deliveryUpdatedAt: new Date('2026-12-11T00:00:00.000Z'),
        progressId: 'c0000008-0000-0000-0000-000000000008',
        progressBody: '[code-task-progress-checklist]\n- missing `[implementer-prs]`\n',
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

    // The tech-design document the task points at.
    expect(data.techDesignRef).toBe(
      'https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md'
    );
    expect(JSON.stringify(data)).not.toContain('prose that must not cross the wire');

    // The delivery fact the queue acts on: the URL, not the marker.
    expect(data.latestDeliveryComment.kind).toBe('delivery');
    expect(data.latestDeliveryComment.markerClass).toBe('[implementer-prs]');
    expect(data.latestDeliveryComment.deliveryUrls).toEqual([
      'https://github.com/Stoffer-Industries/sindustries/pull/1202'
    ]);

    // The progress fact.
    expect(data.latestProgressComment.kind).toBe('progress');
    expect(data.latestProgressComment.markerClass).toBe('[code-task-progress-checklist]');
    expect(data.latestProgressComment.deliveryUrls).toEqual([]);
    // The checklist verdict the classifier reads out of the body today.
    expect(data.latestProgressComment.reportsMissingDelivery).toBe(true);
    // A delivery comment never carries the checklist verdict.
    expect(data.latestDeliveryComment.reportsMissingDelivery).toBe(false);

    // Slice 3(c): the body is GONE — the URL is the fact now.
    expect(data.latestDeliveryComment.text).toBeUndefined();
    expect(data.latestProgressComment.text).toBeUndefined();
  });

  it('ships no facts for a task with no comments', async () => {
    prismaMock.task.findFirst.mockResolvedValue(task());
    const response = await authedRequest(createApp()).get(
      `/api/v1/tasks/${TASK_ID}/workflow-projection`
    );
    expect(response.status).toBe(200);
    const data = response.body.data;
    expect(data.techDesignRef).toBeNull();
    expect(data.latestDeliveryComment).toBeNull();
    expect(data.latestProgressComment).toBeNull();
  });
});
