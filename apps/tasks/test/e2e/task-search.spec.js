import { expect, test } from '@playwright/test';

// Task 9c1ac684 — the Tasks app search did not find a task by its full UUID.
//
// The API-side predicate is proven against a real PostgreSQL database in
// services/tasks-api/test/taskSearch.integration.test.ts. This spec owns the
// UI-wiring half of the fix: the Search box must put the complete UUID on the
// wire as `q` (not a trimmed, partial, or otherwise mangled term), and the
// matching card must be the one that renders.
//
// The route handler mirrors the API contract under test — exact `Task.id`
// equality for a complete canonical dashed UUID (case-insensitive), plus the
// unchanged case-insensitive title/description substring match for every other
// term — so the assertions here are about the app, not about the mock.

const REPORTED_UUID = '39b79a40-e39a-4378-a30d-9bddcbb73a1d';
const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeTask(overrides) {
  return {
    description: '',
    status: 'open',
    statusChangedAt: new Date().toISOString(),
    priority: 'medium',
    taskType: 'code',
    archivedAt: null,
    blocked: false,
    tags: [],
    comments: [],
    ...overrides
  };
}

/** Mirrors `GET /api/v1/tasks?q=` for a single row. */
function matchesQuery(task, q) {
  const term = String(q ?? '').trim();
  if (!term) return true;
  if (CANONICAL_UUID.test(term) && String(task.id).toLowerCase() === term.toLowerCase()) return true;
  const needle = term.toLowerCase();
  return (
    String(task.title).toLowerCase().includes(needle) ||
    String(task.description ?? '').toLowerCase().includes(needle)
  );
}

/**
 * Stub the task collection route and record every `q` the app sends.
 * @param {import('@playwright/test').Page} page
 * @param {Array<object>} tasks
 * @param {string[]} queries
 */
async function stubTaskCollection(page, tasks, queries) {
  await page.route('**/api/v1/tasks**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const isCollection = /\/tasks$/.test(url.pathname);

    if (request.method() === 'GET' && isCollection) {
      const q = url.searchParams.get('q') ?? '';
      queries.push(q);
      const status = url.searchParams.get('status');
      const allowed = status ? new Set(status.split(',').filter(Boolean)) : null;
      const visible = tasks.filter((task) => {
        if (allowed && !allowed.has(task.status)) return false;
        return matchesQuery(task, q);
      });
      await route.fulfill({ json: { data: visible } });
      return;
    }

    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });
}

const MATCHED_TITLE = 'Make staging on-demand only';
const OTHER_TITLE = 'Move GymTrack agent/telemetry endpoints onto Fly';

test('searching the full task UUID returns that task', async ({ page }) => {
  const tasks = [
    makeTask({ id: REPORTED_UUID, title: MATCHED_TITLE }),
    makeTask({ id: '6f49fd94-ebf0-494c-a927-207b6f87bb22', title: OTHER_TITLE })
  ];
  const queries = [];
  await stubTaskCollection(page, tasks, queries);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();

  const search = page.getByRole('textbox', { name: 'Search' });
  await search.fill(REPORTED_UUID);

  // The complete UUID must reach the API as `q`; a truncated or padded term
  // would leave the API-side id equality unreachable.
  await expect.poll(() => queries.at(-1)).toBe(REPORTED_UUID);

  await expect(page.getByRole('button', { name: MATCHED_TITLE })).toBeVisible();
  await expect(page.getByRole('button', { name: OTHER_TITLE })).toHaveCount(0);
});

test('a UUID search is case-insensitive', async ({ page }) => {
  const tasks = [
    makeTask({ id: REPORTED_UUID, title: MATCHED_TITLE }),
    makeTask({ id: '6f49fd94-ebf0-494c-a927-207b6f87bb22', title: OTHER_TITLE })
  ];
  const queries = [];
  await stubTaskCollection(page, tasks, queries);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();

  const search = page.getByRole('textbox', { name: 'Search' });
  await search.fill(REPORTED_UUID.toUpperCase());

  await expect.poll(() => queries.at(-1)).toBe(REPORTED_UUID.toUpperCase());

  await expect(page.getByRole('button', { name: MATCHED_TITLE })).toBeVisible();
  await expect(page.getByRole('button', { name: OTHER_TITLE })).toHaveCount(0);
});

test('an unknown UUID returns no rows', async ({ page }) => {
  const tasks = [
    makeTask({ id: REPORTED_UUID, title: MATCHED_TITLE }),
    makeTask({ id: '6f49fd94-ebf0-494c-a927-207b6f87bb22', title: OTHER_TITLE })
  ];
  const queries = [];
  await stubTaskCollection(page, tasks, queries);

  await page.goto('/');
  await page.getByRole('button', { name: 'Backlog' }).click();

  const search = page.getByRole('textbox', { name: 'Search' });
  await search.fill(UNKNOWN_UUID);

  await expect.poll(() => queries.at(-1)).toBe(UNKNOWN_UUID);

  await expect(page.getByRole('button', { name: MATCHED_TITLE })).toHaveCount(0);
  await expect(page.getByRole('button', { name: OTHER_TITLE })).toHaveCount(0);
});
