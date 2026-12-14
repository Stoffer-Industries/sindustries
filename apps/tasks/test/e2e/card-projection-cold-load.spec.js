import { expect, test } from '@playwright/test';

function summary(overrides = {}) {
  return {
    id: 'card-projection-task',
    title: 'Cold projection task',
    status: 'doing',
    statusChangedAt: '2026-12-14T00:00:00.000Z',
    priority: 'urgent',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    taskType: 'code',
    tags: ['regression'],
    dependencyBlocked: true,
    attentionOwners: ['Quinn'],
    workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }],
    ...overrides
  };
}

async function installApi(page) {
  const state = {
    row: summary(),
    revision: 1,
    detailReads: 0,
    update(patch) {
      state.row = { ...state.row, ...patch };
      state.revision += 1;
    }
  };

  await page.route('**/api/v1/tasks**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/tasks/stream')) {
      await route.fulfill({ status: 503, json: { error: { message: 'stream unavailable' } } });
      return;
    }
    if (request.method() === 'GET' && /\/tasks$/.test(url.pathname)) {
      const etag = `W/\"tasks-summary-v1-${state.revision}-card\"`;
      if (request.headers()['if-none-match'] === etag) {
        await route.fulfill({ status: 304, headers: { etag, 'access-control-expose-headers': 'etag' } });
        return;
      }
      await route.fulfill({
        headers: { etag, 'access-control-expose-headers': 'etag' },
        json: { data: [state.row] }
      });
      return;
    }
    if (request.method() === 'GET' && url.pathname.endsWith(`/tasks/${state.row.id}`)) {
      state.detailReads += 1;
      await route.fulfill({
        json: {
          data: {
            ...state.row,
            description: 'detail-only description',
            comments: [],
            approvals: [],
            attentionOwnerDetails: [],
            dependsOn: [{ id: 'dependency', title: 'Dependency', status: state.row.dependencyBlocked ? 'doing' : 'done' }],
            dependsOnIds: ['dependency']
          }
        }
      });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  return state;
}

function card(page) {
  return page.getByTestId('card-card-projection-task');
}

test('fresh card matches its post-open blocked state and full avatar stack', async ({ page }) => {
  const api = await installApi(page);
  await page.goto('/');

  await expect(card(page)).toHaveClass(/si-card--blocked/);
  await expect(card(page).getByLabel('attention owner Quinn', { exact: true })).toBeVisible();
  await expect(card(page).getByLabel('workflow-gate owner Ash', { exact: true })).toBeVisible();
  await expect(card(page).getByLabel('delivery assignee Rowan', { exact: true })).toBeVisible();

  await card(page).getByRole('button', { name: 'Cold projection task' }).click();
  await expect.poll(() => api.detailReads).toBe(1);
  await page.locator('button.title-close-btn').click();

  await expect(card(page)).toHaveClass(/si-card--blocked/);
  await expect(card(page).locator('.task-owner-stack-item')).toHaveCount(3);
  await expect(card(page).getByLabel('attention owner Quinn', { exact: true })).toBeVisible();
  await expect(card(page).getByLabel('workflow-gate owner Ash', { exact: true })).toBeVisible();
  await expect(card(page).getByLabel('delivery assignee Rowan', { exact: true })).toBeVisible();
});

test('normal refresh replaces hydrated relation values after relation-only changes', async ({ page }) => {
  const api = await installApi(page);
  await page.goto('/');

  await card(page).getByRole('button', { name: 'Cold projection task' }).click();
  await expect.poll(() => api.detailReads).toBe(1);
  await page.locator('button.title-close-btn').click();

  api.update({
    dependencyBlocked: false,
    attentionOwners: ['Tom'],
    workflowGates: []
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  await expect(card(page)).not.toHaveClass(/si-card--blocked/);
  await expect(card(page).getByLabel('attention owner Tom', { exact: true })).toBeVisible();
  await expect(card(page).getByLabel('attention owner Quinn', { exact: true })).toHaveCount(0);
  await expect(card(page).getByLabel('workflow-gate owner Ash', { exact: true })).toHaveCount(0);
  await expect(card(page).getByLabel('delivery assignee Rowan', { exact: true })).toBeVisible();
});
