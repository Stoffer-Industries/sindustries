import { expect, test } from '@playwright/test';

const PHONE_VIEWPORTS = [320, 375, 390, 430, 768];
const ALL_VIEWPORTS = [...PHONE_VIEWPORTS, 1024];
const TASK_ID = '3ce7d26e-0000-4000-8000-000000000001';

const LONG_TITLE =
  'Make the task board genuinely usable on phones without squeezing every card into a desktop-sized lane';
const LONG_TAGS = [
  'mobile-experience',
  'responsive-layout',
  'task-board-navigation',
  'acceptance-evidence',
  'one-uninterrupted-tag-label-that-cannot-fit-on-a-phone-card'
];

function makeTask(status, index) {
  return {
    id: `${TASK_ID.slice(0, -1)}${index}`,
    title: index === 1 ? LONG_TITLE : `${status} task used to verify snapped status columns`,
    description: 'A seeded browser fixture for the mobile task-board layout.',
    status,
    statusChangedAt: '2026-12-15T00:00:00.000Z',
    priority: index === 1 ? 'urgent' : 'medium',
    dueAt: '2026-12-20T00:00:00.000Z',
    archivedAt: null,
    blocked: false,
    tags: index === 1 ? LONG_TAGS : [`${status}-tag`],
    taskType: 'code',
    assignee: 'Rowan',
    approvals: [],
    comments: [],
    attentionOwners: [],
    workflowGates: [],
    dependsOnIds: []
  };
}

const TASKS = ['open', 'ready', 'doing', 'acceptance', 'done'].map((status, index) =>
  makeTask(status, index + 1)
);

async function seed(page) {
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const idMatch = url.pathname.match(/\/tasks\/([^/]+)$/);

    if (method === 'GET' && /\/auth\/session$/.test(url.pathname)) {
      await route.fulfill({ status: 401, json: { error: { message: 'Unauthenticated' } } });
      return;
    }
    if (method === 'GET' && /\/task-types\/[^/]+\/required-approvals$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          data: {
            taskType: 'code',
            requiredApprovals: ['qa_agent'],
            version: 1,
            source: 'builtin-default'
          }
        }
      });
      return;
    }
    if (method === 'GET' && /\/tasks$/.test(url.pathname)) {
      await route.fulfill({ json: { data: TASKS } });
      return;
    }
    if (method === 'GET' && idMatch) {
      await route.fulfill({
        json: { data: TASKS.find((task) => task.id === idMatch[1]) ?? TASKS[0] }
      });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });
}

async function openBoard(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await seed(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Kanban', exact: true }).first().click();
  await expect(page.getByTestId('column-open')).toBeVisible();
}

async function layoutSnapshot(page) {
  return page.evaluate(() => {
    const board = document.querySelector('.board');
    const columns = [...board.querySelectorAll('.si-card-container--column:not(.si-card-container--hidden)')];
    const boardRect = board.getBoundingClientRect();
    const rects = columns.map((column) => column.getBoundingClientRect());
    return {
      boardLeft: boardRect.left,
      clientWidth: board.clientWidth,
      scrollWidth: board.scrollWidth,
      snapType: getComputedStyle(board).scrollSnapType,
      widths: rects.map((rect) => rect.width),
      gaps: rects.slice(1).map((rect, index) => rect.left - rects[index].right)
    };
  });
}

for (const width of PHONE_VIEWPORTS) {
  test(`phone board is one snapped status column per screen at ${width}px`, async ({ page }) => {
    await openBoard(page, width);

    const before = await layoutSnapshot(page);
    expect(before.snapType).toContain('x');
    expect(before.scrollWidth).toBeGreaterThan(before.clientWidth);
    for (const columnWidth of before.widths) {
      expect(columnWidth).toBeGreaterThanOrEqual(width * 0.8);
      expect(columnWidth).toBeLessThanOrEqual(width);
    }
    for (const gap of before.gaps) expect(gap).toBeCloseTo(before.gaps[0], 1);

    const board = page.locator('.board');
    await board.evaluate((element, distance) => {
      element.scrollTo({ left: distance, behavior: 'instant' });
    }, before.widths[0] + before.gaps[0]);
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.board').scrollLeft))
      .toBeGreaterThan(before.widths[0] * 0.8);

    const readyLeft = await page.getByTestId('column-ready').evaluate((element) =>
      element.getBoundingClientRect().left
    );
    expect(readyLeft).toBeCloseTo(before.boardLeft, 0);
  });
}

for (const width of ALL_VIEWPORTS) {
  test(`long-title card remains readable and contained at ${width}px`, async ({ page }) => {
    await openBoard(page, width);

    const card = page.getByTestId(`card-${TASK_ID}`);
    const tags = card.getByTestId('card-footer-tags');
    const meta = card.getByTestId('card-footer-meta');
    await expect(card).toBeVisible();

    const measurement = await card.evaluate((element) => {
      const title = element.querySelector('.task-card-title');
      const tags = element.querySelector('[data-testid="card-footer-tags"]');
      const meta = element.querySelector('[data-testid="card-footer-meta"]');
      const badges = [...tags.querySelectorAll('.si-badge')];
      const titleRange = document.createRange();
      titleRange.selectNodeContents(title);
      const titleRect = title.getBoundingClientRect();
      const tagsRect = tags.getBoundingClientRect();
      const metaRect = meta.getBoundingClientRect();
      const cardRect = element.getBoundingClientRect();
      return {
        titleLines: titleRange.getClientRects().length,
        rowsOverlap:
          tagsRect.right > metaRect.left && metaRect.right > tagsRect.left &&
          tagsRect.bottom > metaRect.top && metaRect.bottom > tagsRect.top,
        cardOverflow: element.scrollWidth - element.clientWidth,
        trailingSpace: cardRect.bottom - Math.max(tagsRect.bottom, metaRect.bottom),
        badges: badges.map((badge) => {
          const style = getComputedStyle(badge);
          const rect = badge.getBoundingClientRect();
          const label = badge.querySelector('.task-card-badge-label');
          const labelStyle = getComputedStyle(label);
          const range = document.createRange();
          range.selectNodeContents(label);
          const fragmentTops = [...range.getClientRects()].map((fragment) => fragment.top);
          return {
            labelLineSpread: Math.max(...fragmentTops) - Math.min(...fragmentTops),
            left: rect.left,
            right: rect.right,
            tagsLeft: tagsRect.left,
            tagsRight: tagsRect.right,
            overflowX: style.overflowX,
            whiteSpace: style.whiteSpace,
            labelOverflow: label.scrollWidth - label.clientWidth,
            labelTextOverflow: labelStyle.textOverflow
          };
        })
      };
    });

    expect(measurement.titleLines).toBeLessThanOrEqual(8);
    expect(measurement.rowsOverlap).toBe(false);
    expect(measurement.cardOverflow).toBeLessThanOrEqual(1);
    expect(measurement.trailingSpace).toBeLessThan(40);
    for (const badge of measurement.badges) {
      expect(badge.labelLineSpread).toBeLessThan(5);
      expect(badge.left).toBeGreaterThanOrEqual(badge.tagsLeft - 1);
      expect(badge.right).toBeLessThanOrEqual(badge.tagsRight + 1);
      expect(badge.overflowX).toBe('hidden');
      expect(badge.whiteSpace).toBe('nowrap');
      expect(badge.labelTextOverflow).toBe('ellipsis');
    }
    if (width !== 768) {
      expect(measurement.badges.some((badge) => badge.labelOverflow > 1)).toBe(true);
    }

    const owners = meta.getByRole('group', { name: /Task ownership/ });
    const date = meta.locator('time');
    const id = meta.getByRole('button', { name: /Copy task ID/ });
    const [ownersBox, dateBox, idBox] = await Promise.all([
      owners.boundingBox(),
      date.boundingBox(),
      id.boundingBox()
    ]);
    expect(ownersBox.x).toBeLessThan(dateBox.x);
    expect(dateBox.x).toBeLessThan(idBox.x);

    await expect(tags).toBeVisible();
  });
}

for (const width of [320, 375, 390, 430]) {
  test(`filters, page width and fixed mobile navigation remain usable at ${width}px`, async ({ page }) => {
    await openBoard(page, width);

    const pageGeometry = await page.evaluate(() => {
      const filter = document.querySelector('.si-card-container--filter').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        filterLeft: filter.left,
        filterRight: filter.right,
        viewportWidth: document.documentElement.clientWidth
      };
    });
    expect(pageGeometry.overflow).toBeLessThanOrEqual(1);
    expect(pageGeometry.filterLeft).toBeGreaterThanOrEqual(0);
    expect(pageGeometry.filterRight).toBeLessThanOrEqual(pageGeometry.viewportWidth + 1);

    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav).toBeVisible();
    for (const button of await nav.getByRole('button').all()) {
      const hit = await button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return target === element || element.contains(target);
      });
      expect(hit).toBe(true);
    }

    const card = page.getByTestId(`card-${TASK_ID}`);
    await card.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const [cardBox, navBox] = await Promise.all([card.boundingBox(), nav.boundingBox()]);
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(navBox.y + 1);

    if (width === 375) {
      await page.screenshot({
        path: 'artifacts/board-mobile-after-375.png',
        fullPage: true
      });
    }
  });
}
