import { expect, test } from '@playwright/test';

// The Tasks API rejects a `code` or `feature` task whose description declares
// no acceptance criteria with 400 `AC_SECTION_MISSING`
// (services/tasks-api/src/lib/taskAcFormat.ts, task 14c91c63). This is that
// exact message, because the create contract is that the API's own message —
// not a generic failure — reaches the user (apps/tasks/SPEC.md, flow 1 step 5).
const AC_SECTION_MISSING_MESSAGE =
  'The description declares no acceptance criteria. A code/feature task must declare its ' +
  'acceptance criteria as canonical `- [ ] AC<n>: <outcome>` lines, because the ' +
  'acceptance-criteria gate grades a task against the criteria it can parse — a task with ' +
  'ZERO criteria is graded against ZERO criteria and passes vacuously.';

// One canonical criterion line, in the exact shape the API parses.
const CANONICAL_AC_LINE = '- [ ] AC1: The create is accepted.';

/**
 * Stub the Tasks API around the create flow.
 *
 * `onCreate` receives the POST body and returns the JSON body the API answers
 * with. A `status` of 400 or more is answered as an error, exactly as the API
 * answers `badRequest(res, violation.code, violation.message)`.
 */
async function stubTasksApi(page, onCreate) {
  const tasks = [];

  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const isCollection = /\/tasks$/.test(url.pathname);

    if (method === 'GET' && isCollection) {
      await route.fulfill({ json: { data: tasks } });
      return;
    }

    if (method === 'POST' && isCollection) {
      const body = request.postDataJSON();
      const answer = await onCreate(body);

      if (answer.status >= 400) {
        await route.fulfill({ status: answer.status, json: answer.body });
        return;
      }

      const created = {
        id: `task-${tasks.length + 1}`,
        title: body.title,
        description: body.description ?? null,
        status: 'ready',
        statusChangedAt: new Date().toISOString(),
        priority: body.priority ?? 'medium',
        assignee: body.assignee ?? null,
        dueAt: body.dueAt ?? null,
        blocked: body.blocked ?? false,
        taskType: body.taskType ?? null,
        tags: (body.tags ?? []).map((tag) => ({ name: tag })),
        archivedAt: null
      };
      tasks.push(created);
      await route.fulfill({ status: 201, json: { data: created } });
      return;
    }

    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  return tasks;
}

/** Open the create form, fill it and submit it. */
async function submitCreateForm(page, { title, taskType, description }) {
  await page.getByRole('button', { name: '+ New Task' }).click();
  const form = page.getByRole('form', { name: 'New task form' });
  await form.getByLabel('New task title').fill(title);
  if (taskType) {
    await form.getByLabel('Content type').selectOption(taskType);
  }
  if (description) {
    await form.getByLabel('Description').fill(description);
  }
  await form.getByRole('button', { name: 'Create task' }).click();
  return form;
}

for (const taskType of ['code', 'feature']) {
  test(`a ${taskType} task with no acceptance criteria is rejected and the API's message surfaces`, async ({ page }) => {
    const bodies = [];

    await stubTasksApi(page, (body) => {
      bodies.push(body);
      return {
        status: 400,
        body: { error: { code: 'AC_SECTION_MISSING', message: AC_SECTION_MISSING_MESSAGE } }
      };
    });

    await page.goto('/');
    const title = `AC-less ${taskType} task`;
    const form = await submitCreateForm(page, { title, taskType });

    // The create sends the payload the API rejects: a `code`/`feature` task
    // whose description is absent, which the API treats as a task that
    // declares no criteria.
    await expect.poll(() => bodies.length).toBe(1);
    expect(bodies[0]).toMatchObject({ title, taskType, description: null });

    // The API's own message reaches the user, not a generic failure.
    const toast = page.locator('.toast-error');
    await expect(toast).toContainText('declares no acceptance criteria');
    await expect(toast).toContainText('canonical');

    // Nothing was created, and the user's input is not thrown away.
    await expect(page.getByRole('button', { name: title })).toHaveCount(0);
    await expect(form.getByLabel('New task title')).toHaveValue(title);
  });
}

test('a code task with one canonical acceptance criterion is accepted', async ({ page }) => {
  const bodies = [];

  await stubTasksApi(page, (body) => {
    bodies.push(body);
    return { status: 201, body: {} };
  });

  await page.goto('/');
  const title = 'Canonical AC code task';
  await submitCreateForm(page, { title, taskType: 'code', description: CANONICAL_AC_LINE });

  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toMatchObject({ title, taskType: 'code', description: CANONICAL_AC_LINE });

  await expect(page.locator('.toast-success')).toContainText('Task created');
  await expect(page.getByRole('button', { name: title })).toBeVisible();
});

test('research, content and untyped tasks are exempt from the acceptance-criteria requirement', async ({ page }) => {
  const bodies = [];

  await stubTasksApi(page, (body) => {
    bodies.push(body);
    return { status: 201, body: {} };
  });

  await page.goto('/');

  // `research` and `content` have no acceptance-criteria coverage gate, and an
  // untyped task is not covered either — so all three are created with no
  // criteria declared.
  for (const taskType of ['research', 'content', '']) {
    const title = `Exempt ${taskType || 'untyped'} task`;
    await submitCreateForm(page, { title, taskType: taskType || undefined });
    await expect(page.getByRole('button', { name: title })).toBeVisible();
  }

  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies.map((body) => body.taskType)).toEqual(['research', 'content', null]);
  expect(bodies.every((body) => body.description === null)).toBe(true);
});
