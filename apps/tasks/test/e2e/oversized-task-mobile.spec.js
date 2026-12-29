import { expect, test } from '@playwright/test';

const TASK_ID = 'e1fb80f5-01cd-4cd4-9abc-348e5499a02c';
const COMMENT_COUNT = 228;
const LARGE_COMMENT = [
  '[lobster-state]',
  '',
  '\`\`\`json',
  JSON.stringify({ status: 'doing', evidence: 'x'.repeat(820) }),
  '\`\`\`'
].join('\n');

function taskDetail() {
  return {
    id: TASK_ID,
    title: 'Oversized task with a long comment history',
    description: '# Task\n\n' + '- Acceptance evidence\n'.repeat(390),
    status: 'open',
    statusChangedAt: '2026-12-28T00:00:00.000Z',
    priority: 'urgent',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    taskType: 'code',
    tags: ['tasks-ui'],
    dependencyBlocked: false,
    attentionOwners: [],
    workflowGates: [],
    approvals: [],
    dependsOn: [],
    comments: Array.from({ length: COMMENT_COUNT }, (_, index) => ({
      id: `comment-${index}`,
      author: index % 2 === 0 ? 'Rowan' : 'feature_task_lobster',
      text: `${LARGE_COMMENT}\n\nComment ${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString()
    }))
  };
}

function taskSummary(task) {
  const {
    id, title, status, statusChangedAt, priority, dueAt, completedAt, assignee,
    archivedAt, blocked, createdAt, updatedAt, taskType, tags,
    dependencyBlocked, attentionOwners, workflowGates
  } = task;
  return {
    id, title, status, statusChangedAt, priority, dueAt, completedAt, assignee,
    archivedAt, blocked, createdAt, updatedAt, taskType, tags,
    dependencyBlocked, attentionOwners, workflowGates
  };
}

async function seed(page) {
  const detail = taskDetail();
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());

    if (method === 'GET' && /\/auth\/session$/.test(url.pathname)) {
      await route.fulfill({ status: 401, json: { error: { message: 'Unauthenticated' } } });
      return;
    }
    if (method === 'GET' && /\/task-types\/[^/]+\/required-approvals$/.test(url.pathname)) {
      await route.fulfill({
        json: { data: { taskType: 'code', requiredApprovals: ['qa_agent'], version: 1 } }
      });
      return;
    }
    if (method === 'GET' && /\/tasks$/.test(url.pathname)) {
      await route.fulfill({ json: { data: [taskSummary(detail)] } });
      return;
    }
    if (method === 'GET' && url.pathname.endsWith(`/tasks/${TASK_ID}`)) {
      await route.fulfill({ json: { data: detail } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });
}

test('an e1fb80f5-sized history stays bounded on a mobile WebKit viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(page);
  await page.goto('/');

  await page.getByText('Oversized task with a long comment history').click();

  const comments = page.getByRole('list', { name: 'Task comments' });
  await expect(comments).toBeVisible();
  await expect(comments.getByRole('listitem')).toHaveCount(20);
  await expect(page.getByText('228 comments')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show 20 older comments' })).toBeVisible();

  const mounted = await page.evaluate(() => ({
    commentCards: document.querySelectorAll('.comment-card').length,
    markdownBodies: document.querySelectorAll('.comment-body').length,
    elements: document.getElementsByTagName('*').length,
    bodyScrollHeight: document.body.scrollHeight
  }));

  expect(mounted.commentCards).toBe(20);
  expect(mounted.markdownBodies).toBe(20);
  expect(mounted.elements).toBeLessThan(1000);

  await page.getByRole('button', { name: 'Show 20 older comments' }).click();
  await expect(comments.getByRole('listitem')).toHaveCount(40);
});
