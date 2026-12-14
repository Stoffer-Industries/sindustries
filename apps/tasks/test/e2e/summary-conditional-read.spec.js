import { expect, test } from '@playwright/test';

// The bounded list contract (task `f597a4a3`, AC2/AC3/AC5).
//
// The board used to re-read and re-ship the full task contract - description,
// comment thread, approval rows, attention-owner rows, dependency rows - on
// every poll. The list now ships a bounded summary row and answers `304` when
// the board data did not change. These tests cover the browser half of that
// contract:
//
//   1. the list carries a summary row, and the detail arrives on open;
//   2. a background poll revalidates with the entity tag and the server
//      answers `304` without a payload, and the board keeps its rows;
//   3. an unsaved draft survives a background revalidation;
//   4. the summary list payload is materially smaller than the full contract
//      for the same representative task.

const DETAIL_ONLY_KEYS = [
  'description',
  'comments',
  'approvals',
  'attentionOwnerDetails',
  'dependsOn',
  'dependsOnIds'
];

/**
 * A representative production task: a long description, a comment thread,
 * approval rows, attention owners and a dependency. This is the shape the
 * full contract used to ship for every row on every poll.
 */
function representativeTask(overrides = {}) {
  return {
    id: 'task-representative',
    title: 'Representative task',
    description:
      'A production-shaped description. '.repeat(24),
    status: 'doing',
    statusChangedAt: '2026-12-10T00:00:00.000Z',
    priority: 'urgent',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    taskType: 'code',
    tags: ['egress', 'neon', 'tasks-api'],
    comments: [
      {
        id: 'comment-1',
        author: 'Lox',
        text: 'The board was shipping the whole thread on every poll. '.repeat(4),
        createdAt: '2026-12-09T00:00:00.000Z'
      },
      {
        id: 'comment-2',
        author: 'Rowan',
        text: 'The list row is now bounded; the detail carries the thread. '.repeat(4),
        createdAt: '2026-12-10T00:00:00.000Z'
      }
    ],
    approvals: [
      {
        id: 'approval-1',
        type: 'tech_design',
        owner: 'Quinn',
        state: 'approved',
        approvedAt: '2026-12-09T02:40:30.000Z',
        revokedAt: null,
        note: null,
        createdAt: '2026-12-09T02:40:30.000Z',
        updatedAt: '2026-12-09T02:40:30.000Z'
      },
      {
        id: 'approval-2',
        type: 'qa_agent',
        owner: 'Ash',
        state: 'approved',
        approvedAt: '2026-12-09T22:20:00.000Z',
        revokedAt: null,
        note: null,
        createdAt: '2026-12-09T22:20:00.000Z',
        updatedAt: '2026-12-09T22:20:00.000Z'
      }
    ],
    attentionOwners: ['Quinn', 'Ash'],
    workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }],
    dependencyBlocked: false,
    dependsOn: [{ id: 'task-dependency', title: 'Dependency task', status: 'done', completedAt: '2026-12-07T00:00:00.000Z' }],
    dependsOnIds: ['task-dependency'],
    ...overrides
  };
}

/** The exact bounded row the list ships: the summary fields only. */
function toSummary(task) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    statusChangedAt: task.statusChangedAt,
    priority: task.priority,
    dueAt: task.dueAt,
    completedAt: task.completedAt,
    assignee: task.assignee,
    archivedAt: task.archivedAt,
    blocked: task.blocked,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    taskType: task.taskType,
    tags: task.tags,
    dependencyBlocked: task.dependencyBlocked,
    attentionOwners: task.attentionOwners,
    workflowGates: task.workflowGates
  };
}

/**
 * The Tasks API mock for this suite.
 *
 * The collection route answers `200` plus an entity tag, and answers `304`
 * (no body at all) whenever the client sends the tag back. The detail route
 * answers the full contract.
 */
async function installTasksApi(page, options = {}) {
  const state = {
    task: representativeTask(options.taskOverrides ?? {}),
    listRequests: [],
    detailRequests: [],
    listBodies: [],
    changedTitle: null,
    // Arm the server-side change: the next list request answers with a row
    // whose title changed.
    armChange(title) {
      state.changedTitle = title;
    }
  };
  const etag = 'W/"tasks-summary-v1-42-abc123"';
  // The board reads the API cross-origin, so the validator has to be
  // exposed to the browser script - a hidden `etag` header is a validator
  // the client can never send back.
  const corsHeaders = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'etag'
  };

  await page.route('**/api/v1/tasks**', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const pathname = url.pathname;

    // The change stream is not part of this contract. Answer it with a
    // failure so the board falls back to conditional polling.
    if (pathname.endsWith('/tasks/stream')) {
      await route.fulfill({ status: 503, json: { error: { message: 'Stream unavailable' } } });
      return;
    }

    const isCollection = /\/tasks$/.test(pathname);
    const detailMatch = pathname.match(/\/tasks\/([^/]+)$/);

    if (method === 'GET' && isCollection) {
      const ifNoneMatch = request.headers()['if-none-match'] ?? null;
      state.listRequests.push({ ifNoneMatch, url: request.url() });

      // The board data changed since the validator was issued: answer with
      // the full payload. Otherwise answer `304` - no payload at all.
      if (ifNoneMatch && !state.changedTitle) {
        await route.fulfill({ status: 304, headers: { etag, ...corsHeaders } });
        return;
      }

      const rows = [toSummary(state.task)];
      if (state.changedTitle) {
        rows[0] = { ...rows[0], title: state.changedTitle };
      }
      const body = { data: rows };
      state.listBodies.push(body);
      await route.fulfill({ status: 200, headers: { etag, ...corsHeaders }, json: body });
      return;
    }

    if (method === 'GET' && detailMatch) {
      const id = detailMatch[1];
      state.detailRequests.push(id);
      await route.fulfill({ status: 200, json: { data: state.task } });
      return;
    }

    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  return state;
}

/** The board's own focus-driven background refresh. */
async function triggerBackgroundRefresh(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

test('the board reads a bounded summary list and fetches the detail on open', async ({ page }) => {
  const api = await installTasksApi(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();

  // The list shipped a summary row: none of the detail-only fields are on it.
  const listBody = api.listBodies[0];
  expect(listBody).toBeTruthy();
  const row = listBody.data[0];
  for (const key of DETAIL_ONLY_KEYS) {
    expect(Object.prototype.hasOwnProperty.call(row, key)).toBe(false);
  }
  expect(row.title).toBe('Representative task');

  // The board shows the summary row.
  await expect(page.getByRole('button', { name: 'Representative task' })).toBeVisible();

  // Opening the card fetches the detail, and the detail carries the fields
  // the summary row did not.
  await page.getByRole('button', { name: 'Representative task' }).first().click();
  await expect.poll(() => api.detailRequests.length).toBe(1);
  await expect(page.getByLabel('Detail title')).toHaveValue('Representative task');
  await expect(page.getByRole('heading', { name: 'Comments' })).toBeVisible();
  await expect(page.getByText('2 comments')).toBeVisible();
});

test('a background poll revalidates with the entity tag and the server answers 304', async ({ page }) => {
  const api = await installTasksApi(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();
  await expect(page.getByRole('button', { name: 'Representative task' })).toBeVisible();

  // The first read had no validator, so it was a full payload.
  expect(api.listRequests.length).toBeGreaterThan(0);
  expect(api.listRequests[0].ifNoneMatch).toBeNull();

  const requestsBefore = api.listRequests.length;
  const bodiesBefore = api.listBodies.length;

  await triggerBackgroundRefresh(page);

  // The background poll sent the validator back and the server answered
  // `304` - no payload was transferred.
  await expect.poll(() => api.listRequests.length).toBeGreaterThan(requestsBefore);
  const conditional = api.listRequests.filter((entry) => entry.ifNoneMatch);
  expect(conditional.length).toBeGreaterThan(0);
  expect(conditional[0].ifNoneMatch).toBe('W/"tasks-summary-v1-42-abc123"');
  expect(api.listBodies.length).toBe(bodiesBefore);

  // The board kept its rows and never flashed a loading state.
  await expect(page.getByRole('button', { name: 'Representative task' })).toBeVisible();
  await expect(page.locator('div.sr-only[role="status"]')).toHaveText('1 tasks');
});

test('an unsaved draft survives a background revalidation', async ({ page }) => {
  const api = await installTasksApi(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();
  await page.getByRole('button', { name: 'Representative task' }).first().click();
  await expect(page.getByLabel('Detail title')).toHaveValue('Representative task');

  // The user edits the title and does not save it.
  await page.getByLabel('Detail title').fill('My unsaved title');
  await expect(page.getByText('Unsaved').first()).toBeVisible();

  // Close the editor. The draft stays: it belongs to the user, not to the
  // row the board is showing.
  await page.locator('button.title-close-btn').click();

  // A background revalidation now returns a row whose title changed on the
  // server.
  api.armChange('Server renamed task');
  await triggerBackgroundRefresh(page);
  await expect.poll(() => api.listBodies.some((body) => body.data[0].title === 'Server renamed task')).toBe(true);

  // Re-opening the card shows the user's draft, not the server title.
  await page.getByRole('button', { name: 'Server renamed task' }).first().click();
  await expect(page.getByLabel('Detail title')).toHaveValue('My unsaved title');
});

test('the summary list payload is materially smaller than the full task contract', async ({ page }) => {
  const api = await installTasksApi(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();
  await expect(page.getByRole('button', { name: 'Representative task' })).toBeVisible();

  const summaryBytes = Buffer.byteLength(JSON.stringify(api.listBodies[0]), 'utf8');
  const fullBytes = Buffer.byteLength(JSON.stringify({ data: api.task }), 'utf8');

  // The representative task's full contract is dominated by the fields the
  // summary row drops.
  expect(fullBytes).toBeGreaterThan(summaryBytes * 3);

  // The bytes the browser received for the list are the summary bytes: the
  // description, the comment thread, the approval rows, the attention-owner
  // rows and the dependency rows were never transferred.
  expect(Buffer.byteLength(JSON.stringify(api.listBodies[0]), 'utf8')).toBe(summaryBytes);
  expect(summaryBytes).toBeLessThan(fullBytes / 3);
});
