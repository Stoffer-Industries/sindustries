import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acCoverageRequiredForTaskType,
  findAcFormatViolation
} from '../src/lib/taskAcFormat.ts';

// Task 14c91c63: a `code`/`feature` task can still be created (or re-described)
// with ZERO acceptance criteria, and the AC-coverage gate then grades it
// against ZERO criteria and passes it vacuously. The shipped gate
// (`findAcFormatViolation`, task 6bf6e9a4) only fires on something that LOOKS
// like an attempt at a criterion — an AC-labelled item in the wrong shape, or
// an "Acceptance Criteria" heading with nothing parseable under it. A
// description with NEITHER returns `null`: no violation, accepted.
//
// These tests pin the new `AC_SECTION_MISSING` rule end to end:
//   - the committed fixture (AC4) fixes the three required cases;
//   - the route tests fix the behaviour of POST /tasks (AC1) and
//     PATCH /tasks/:id (AC2) with the real router, and the `content`/
//     `research` exemption (AC3).

const REPO_ROOT = resolve(
  dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..'
);

type FixtureCase = {
  id: string;
  taskType: string | null;
  expectedCode: string | null;
  description: string | null;
};

const FIXTURE = JSON.parse(
  readFileSync(
    resolve(REPO_ROOT, 'services/tasks-api/test/fixtures/ac-section-missing-cases.json'),
    'utf8'
  )
) as { cases: FixtureCase[] };

describe('AC_SECTION_MISSING — committed regression fixture (AC4)', () => {
  it('loads the committed fixture', () => {
    expect(FIXTURE.cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(FIXTURE.cases.map((c) => [c.id, c] as const))(
    '%s behaves as the fixture records',
    (_id, fixtureCase) => {
      const violation = findAcFormatViolation(fixtureCase.description, {
        requireAcSection: acCoverageRequiredForTaskType(fixtureCase.taskType)
      });
      expect(violation?.code ?? null).toBe(fixtureCase.expectedCode);
    }
  );

  it('rejects a code task with zero ACs and accepts the same text with one canonical AC', () => {
    const withoutCriteria = '## Why\n\nA code task with no acceptance criteria.\n';
    const withCriteria =
      '## Why\n\nA code task with no acceptance criteria.\n\n' +
      '## Acceptance Criteria\n\n- [ ] AC1: A code task with zero ACs is rejected.\n';

    expect(
      findAcFormatViolation(withoutCriteria, {
        requireAcSection: acCoverageRequiredForTaskType('code')
      })?.code
    ).toBe('AC_SECTION_MISSING');
    expect(
      findAcFormatViolation(withCriteria, {
        requireAcSection: acCoverageRequiredForTaskType('code')
      })
    ).toBeNull();
  });

  it('exempts content, research and untyped tasks (AC3)', () => {
    expect(acCoverageRequiredForTaskType('content')).toBe(false);
    expect(acCoverageRequiredForTaskType('research')).toBe(false);
    expect(acCoverageRequiredForTaskType(null)).toBe(false);
    expect(acCoverageRequiredForTaskType('code')).toBe(true);
    expect(acCoverageRequiredForTaskType('feature')).toBe(true);

    const noCriteria = '## Why\n\nA task with no acceptance criteria.\n';
    for (const taskType of ['content', 'research', null]) {
      expect(
        findAcFormatViolation(noCriteria, {
          requireAcSection: acCoverageRequiredForTaskType(taskType)
        })
      ).toBeNull();
    }
  });

  it('leaves the existing error codes in place (a heading with no criterion is still NOT_GRADEABLE)', () => {
    const withHeading = '## Acceptance Criteria\n\n- The parser recognises both forms\n';
    expect(
      findAcFormatViolation(withHeading, { requireAcSection: true })?.code
    ).toBe('AC_SECTION_NOT_GRADEABLE');
    expect(
      findAcFormatViolation('- [x] AC1 - not canonical', { requireAcSection: true })?.code
    ).toBe('AC_FORMAT_NOT_CANONICAL');
  });

  it('treats an ABSENT description as the omission case (Quinn review must-fix 1)', () => {
    // A `code`/`feature` task with no description at all declares no
    // acceptance criteria — the early return for an absent description must
    // not beat the requirement.
    for (const absent of [null, undefined, '', '   ', '\n\t ']) {
      expect(
        findAcFormatViolation(absent, { requireAcSection: true })?.code
      ).toBe('AC_SECTION_MISSING');
    }
    // The exemption types are unaffected: no description is still accepted.
    for (const exempt of ['content', 'research', null]) {
      expect(
        findAcFormatViolation(null, {
          requireAcSection: acCoverageRequiredForTaskType(exempt)
        })
      ).toBeNull();
    }
  });
});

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

beforeEach(() => {
  // Clear call history between tests so a `not.toHaveBeenCalled()` assertion
  // in one test cannot be satisfied-or-broken by a call from an earlier one.
  // `clearAllMocks` keeps the implementations set by each test.
  vi.clearAllMocks();
});

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Task',
    description: null,
    status: 'open',
    statusChangedAt: new Date('2026-03-01T00:00:00.000Z'),
    priority: 'medium',
    dueAt: null,
    assignee: null,
    archivedAt: null,
    blocked: false,
    specChecksum: null,
    taskType: 'code',
    createdAt: new Date('2026-03-01T00:00:00.000Z'),
    updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    tags: [],
    dependencies: [],
    approvals: [],
    comments: [],
    ...overrides
  };
}

async function postTask(body: Record<string, unknown>) {
  const { authedRequest } = await import('./helpers/auth');
  return authedRequest(createApp())
    .post('/api/v1/tasks')
    .send(body);
}

async function patchTask(body: Record<string, unknown>) {
  const { authedRequest } = await import('./helpers/auth');
  return authedRequest(createApp())
    .patch('/api/v1/tasks/11111111-1111-1111-1111-111111111111')
    .send(body);
}

describe('routes: POST /tasks rejects a code/feature task with zero acceptance criteria (AC1)', () => {
  it('rejects a code task with zero acceptance criteria', async () => {
    const response = await postTask({
      title: 'A code task with no criteria',
      taskType: 'code',
      description: '## Why\n\nA code task with no acceptance criteria.\n'
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.create).not.toHaveBeenCalled();
  });

  it('rejects a feature task with zero acceptance criteria', async () => {
    const response = await postTask({
      title: 'A feature task with no criteria',
      taskType: 'feature',
      description: 'A feature task with no acceptance criteria.\n'
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
  });

  it('does not reject a content task with zero acceptance criteria (AC3)', async () => {
    prismaMock.tag.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback(prismaMock)
    );
    prismaMock.task.create.mockResolvedValue(taskRow({ taskType: 'content' }));

    const response = await postTask({
      title: 'A content task with no criteria',
      taskType: 'content',
      description: '## Why\n\nA content task with no acceptance criteria.\n'
    });
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.create).toHaveBeenCalled();
  });

  it('rejects a code task with NO description at all (Quinn review must-fix 1)', async () => {
    // The create form sends `description: newTask.description.trim() || null`,
    // so an empty description box reached the API as null and created an
    // AC-less code task.
    const response = await postTask({
      title: 'A code task with no description',
      taskType: 'code'
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.create).not.toHaveBeenCalled();
  });

  it('does not reject a content task with NO description at all (AC3)', async () => {
    prismaMock.tag.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback(prismaMock)
    );
    prismaMock.task.create.mockResolvedValue(taskRow({ taskType: 'content' }));

    const response = await postTask({
      title: 'A content task with no description',
      taskType: 'content'
    });
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.create).toHaveBeenCalled();
  });
});

describe('routes: PATCH /tasks/:id rejects a re-description with zero acceptance criteria (AC2)', () => {
  it('rejects re-describing a code task into a description with zero criteria', async () => {
    prismaMock.task.findFirst.mockResolvedValue(taskRow({ taskType: 'code' }));

    const response = await patchTask({
      description: '## Why\n\nA code task with no acceptance criteria.\n'
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('does not reject re-describing a content task into a description with zero criteria (AC3)', async () => {
    prismaMock.task.findFirst.mockResolvedValue(taskRow({ taskType: 'content' }));
    prismaMock.task.update.mockResolvedValue(taskRow({ taskType: 'content' }));

    const response = await patchTask({
      description: '## Why\n\nA content task with no acceptance criteria.\n'
    });
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
  });

  it('rejects flipping a task to code when it carries no criteria (Quinn review must-fix 2)', async () => {
    // The gate used to run only inside `if (description !== undefined)`, so a
    // PATCH that changed ONLY the type never reached it.
    prismaMock.task.findFirst.mockResolvedValue(
      taskRow({ taskType: 'content', description: '## Why\n\nNo criteria here.\n' })
    );

    const response = await patchTask({ taskType: 'code' });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('rejects clearing the description of a code task (Quinn review must-fix 3)', async () => {
    prismaMock.task.findFirst.mockResolvedValue(
      taskRow({
        taskType: 'code',
        description: '## Why\n\nHas criteria.\n\n- [ ] AC1: A thing happens.\n'
      })
    );

    const response = await patchTask({ description: '' });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('still accepts flipping a task to code when it already carries criteria (must-fix 2 control)', async () => {
    prismaMock.task.findFirst.mockResolvedValue(
      taskRow({
        taskType: 'content',
        description: '## Why\n\nHas criteria.\n\n- [ ] AC1: A thing happens.\n'
      })
    );
    prismaMock.task.update.mockResolvedValue(taskRow({ taskType: 'code' }));

    const response = await patchTask({ taskType: 'code' });
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.update).toHaveBeenCalled();
  });
});

// Task c956910e (AC3): a bullet that merely REFERENCES an already-defined
// AC label - the exact shape that made task `6bf6e9a4`'s own description
// permanently un-editable - must be accepted end to end through the real
// POST /tasks and PATCH /tasks/:id routes, not just the unit-level
// findAcFormatViolation call.
describe('routes: a reference to an already-defined AC label is accepted end to end (task c956910e, AC3)', () => {
  const referencingDescription = [
    '## Acceptance Criteria',
    '',
    '- [x] AC1: task_description_acs recognises both the canonical and prose forms',
    '',
    '**Scope is now explicitly both sides of the same choke point:**',
    '- AC1 (already written above) covers the task-description side.'
  ].join('\n');

  it('POST /tasks creates a code task whose description references an already-defined AC', async () => {
    prismaMock.tag.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback(prismaMock)
    );
    prismaMock.task.create.mockResolvedValue(
      taskRow({ taskType: 'code', description: referencingDescription })
    );

    const response = await postTask({
      title: 'A code task whose scope notes reference AC1',
      taskType: 'code',
      description: referencingDescription
    });
    expect(response.body?.error?.code).not.toBe('AC_FORMAT_NOT_CANONICAL');
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.create).toHaveBeenCalled();
  });

  it('PATCH /tasks/:id re-describing a task with the same referencing shape is accepted', async () => {
    prismaMock.task.findFirst.mockResolvedValue(
      taskRow({ taskType: 'code', description: '- [ ] AC1: Old outcome\n' })
    );
    prismaMock.task.update.mockResolvedValue(
      taskRow({ taskType: 'code', description: referencingDescription })
    );

    const response = await patchTask({ description: referencingDescription });
    expect(response.body?.error?.code).not.toBe('AC_FORMAT_NOT_CANONICAL');
    expect(response.body?.error?.code).not.toBe('AC_SECTION_MISSING');
    expect(prismaMock.task.update).toHaveBeenCalled();
  });

  it('POST /tasks still rejects a genuine prose-form criterion with no earlier canonical definition', async () => {
    const response = await postTask({
      title: 'A code task with a prose-form criterion',
      taskType: 'code',
      description: '## Acceptance Criteria\n\n- AC1. The parser recognises both forms\n'
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(prismaMock.task.create).not.toHaveBeenCalled();
  });

  // Quinn's review of PR #1368 (2027-01-02): the reference-bullet exemption
  // must not swallow a same-label bullet that the Rust AC extractor reads
  // as a CRITERION. End to end through the real route, because the gate is
  // what stops a second, differently-shaped AC1 from entering the board.
  it('POST /tasks still rejects a same-label bullet in the Rust prose form', async () => {
    const response = await postTask({
      title: 'A code task that restates AC1 in prose',
      taskType: 'code',
      description: [
        '## Acceptance Criteria',
        '',
        '- [ ] AC1: The parser recognises both forms',
        '- AC1: The parser recognises both forms (restated)'
      ].join('\n')
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(prismaMock.task.create).not.toHaveBeenCalled();
  });

  it('PATCH /tasks/:id still rejects a same-label bullet in the Rust prose form', async () => {
    prismaMock.task.findFirst.mockResolvedValue(
      taskRow({ taskType: 'code', description: '- [ ] AC1: Old outcome\n' })
    );

    const response = await patchTask({
      description: [
        '## Acceptance Criteria',
        '',
        '- [ ] AC1: The parser recognises both forms',
        '- [x] AC1 - The parser recognises both forms (restated)'
      ].join('\n')
    });
    expect(response.status).toBe(400);
    expect(response.body?.error?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });
});
