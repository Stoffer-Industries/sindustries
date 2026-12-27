import { expect, test } from '@playwright/test';

/**
 * AC2's e2e proof - task 19690ed8, Quinn's approved tech design
 * (`docs/specs/tasks-board-jerky-refresh-tech-design.md`, test-plan row AC2):
 *
 *   "with the board open, trigger a background catch-up (a resync frame or a
 *    poll); assert the visible card order and the window scroll position are
 *    unchanged, and that a card whose own status changed does move"
 *
 * The whole API is mocked, the change stream included, so the spec needs no
 * live tasks-api and no network.
 *
 * The server's list order is `updatedAt` descending. That is what makes
 * the order assertion bite: a fleet write to an UNRELATED task changes the
 * order the server hands back, so an implementation that REPLACES the list
 * moves the card the viewer is reading (the bumped row jumps to the front),
 * while an implementation that RECONCILES by id keeps every card where the
 * viewer left it.
 */

const VIEWPORT = { width: 1280, height: 720 };

// The card the viewer is reading. It is the topmost card in the viewport
// after the scroll, so it is the anchor the board restores after a catch-up.
const READER = 'board-doing-5';

function summary(overrides = {}) {
  return {
    id: 'board-task',
    title: 'Board task',
    status: 'doing',
    statusChangedAt: '2026-12-27T00:00:00.000Z',
    priority: 'normal',
    dueAt: null,
    completedAt: null,
    assignee: 'Rowan',
    archivedAt: null,
    blocked: false,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    taskType: 'code',
    tags: [],
    dependencyBlocked: false,
    attentionOwners: [],
    workflowGates: [],
    ...overrides
  };
}

/**
 * The board's column: eight cards that share every sort key (priority,
 * readiness, creation date), so the visible order is decided by the order
 * the board holds them in - which is exactly what a catch-up must not
 * change.
 */
function doingRows() {
  return Array.from({ length: 8 }, (_, index) => summary({
    id: `board-doing-${index + 1}`,
    title: `Reading card ${index + 1}`
  }));
}

function boardRows() {
  return [...doingRows(), summary({ id: 'board-open-1', title: 'Unrelated task', status: 'open' })];
}

/**
 * Mock the whole API. The change stream is held open until the test
 * releases it, so a `resync` frame can be delivered at a moment the test
 * chooses - after the board has settled and the viewer has scrolled.
 *
 * `streamMode: 'fail'` is the other half: the stream cannot be established,
 * so the board drops to `fallback` and reloads the list on the FALLBACK
 * INTERVAL - a timer, with no server frame in it at all. That is the other
 * trigger AC1 names.
 */
async function installApi(page, { streamMode = 'hold' } = {}) {
  const state = {
    rows: boardRows(),
    revision: 1,
    listReads: 0,
    streamBody: '',
    releaseStream: null,
    /**
     * A fleet write to a task the viewer is NOT reading about: the task's
     * own display-relevant fields are untouched, only `updatedAt` moves.
     */
    bumpUpdatedAt(id) {
      state.rows = state.rows.map((row) => (row.id === id
        ? { ...row, updatedAt: new Date(Date.parse(row.updatedAt) + 60_000).toISOString() }
        : row));
      state.revision += 1;
    },
    changeStatus(id, status) {
      state.rows = state.rows.map((row) => (row.id === id
        ? { ...row, status, statusChangedAt: new Date(Date.parse(row.statusChangedAt) + 60_000).toISOString() }
        : row));
      state.revision += 1;
    },
    changeTitle(id, title) {
      state.rows = state.rows.map((row) => (row.id === id ? { ...row, title } : row));
      state.revision += 1;
    },
    /** The order the server hands back: newest write first. */
    serverOrder() {
      return [...state.rows].sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
        return a.id < b.id ? -1 : 1;
      });
    }
  };

  await page.route('**/api/v1/tasks**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.pathname.endsWith('/tasks/stream')) {
      if (streamMode === 'fail') {
        // The stream cannot be established, so the board falls back to
        // polling. Nothing the server sends will ever reach the board here.
        await route.fulfill({ status: 503, json: { error: { message: 'stream unavailable' } } });
        return;
      }
      await new Promise((resolve) => { state.releaseStream = resolve; });
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: state.streamBody
      });
      return;
    }

    if (request.method() === 'GET' && /\/tasks$/.test(url.pathname)) {
      state.listReads += 1;
      const etag = `W/"tasks-summary-v1-${state.revision}-board"`;
      if (request.headers()['if-none-match'] === etag) {
        await route.fulfill({ status: 304, headers: { etag, 'access-control-expose-headers': 'etag' } });
        return;
      }
      await route.fulfill({
        headers: { etag, 'access-control-expose-headers': 'etag' },
        json: { data: state.serverOrder() }
      });
      return;
    }

    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  return state;
}

/**
 * Deliver a `resync` frame: the server tells the client it cannot catch up
 * incrementally, so the board has to reload the whole list in the
 * background.
 */
function resyncFrame(reason = 'cursor_expired') {
  return [
    'event: hello',
    'id: stream-1',
    'data: {"cursor":"cursor-0"}',
    '',
    'event: resync',
    'id: stream-2',
    `data: {"reason":"${reason}","cursor":"cursor-1"}`,
    '',
    ''
  ].join('\n');
}

async function releaseStream(api, body) {
  api.streamBody = body;
  api.releaseStream();
}

async function cardOrder(page, status) {
  // The cards are the direct children of the column's list items; the card's
  // own footer elements carry `card-` test ids too.
  return page.getByTestId(`column-${status}`).locator('li > [data-testid^="card-"]').evaluateAll((nodes) => (
    nodes.map((node) => node.getAttribute('data-testid'))
  ));
}

async function cardTop(page, id) {
  return page.evaluate((cardId) => {
    const element = document.querySelector(`[data-testid="card-${cardId}"]`);
    return element ? element.getBoundingClientRect().top : null;
  }, id);
}

async function scrollY(page) {
  return page.evaluate(() => window.scrollY);
}

/**
 * Put the reader's card just below the top of the viewport. The card above
 * it is then entirely above the viewport, so the board's scroll anchor is
 * the reader's card - the one a background catch-up must not move.
 */
async function scrollToReader(page) {
  await page.evaluate((cardId) => {
    const element = document.querySelector(`[data-testid="card-${cardId}"]`);
    const top = element.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 30));
  }, READER);
  // The anchor is captured on scroll, one animation frame later.
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

/**
 * The same position the resync tests scroll to, for a board whose clock is
 * faked: the board captures its scroll anchor on the next animation frame
 * after a scroll, and with a faked clock that frame only happens when the
 * clock is advanced.
 */
async function scrollToReaderWithClock(page) {
  await page.evaluate((cardId) => {
    const element = document.querySelector(`[data-testid="card-${cardId}"]`);
    const top = element.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 30));
  }, READER);
  await page.clock.runFor(100);
}

async function readTrace(page) {
  await page.getByRole('button', { name: 'Copy diagnostics' }).click();
  return page.evaluate(() => navigator.clipboard.readText());
}

test.use({
  viewport: VIEWPORT,
  permissions: ['clipboard-read', 'clipboard-write']
});

test('a background catch-up does not move the cards the viewer is reading', async ({ page }) => {
  const api = await installApi(page);
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-1')).toBeVisible();
  await expect(page.getByTestId('card-board-doing-8')).toBeVisible();

  const orderBefore = await cardOrder(page, 'doing');
  expect(orderBefore).toEqual([
    'card-board-doing-1', 'card-board-doing-2', 'card-board-doing-3', 'card-board-doing-4',
    'card-board-doing-5', 'card-board-doing-6', 'card-board-doing-7', 'card-board-doing-8'
  ]);

  await scrollToReader(page);
  const topBefore = await cardTop(page, READER);
  const scrollBefore = await scrollY(page);
  expect(scrollBefore).toBeGreaterThan(0);

  // A fleet write to a card the viewer is reading: the card's own
  // display-relevant fields (status, priority, creation date) are untouched,
  // only `updatedAt` moves - so the server hands the list back in a
  // different order.
  api.bumpUpdatedAt('board-doing-3');
  await releaseStream(api, resyncFrame('cursor_expired'));

  // The catch-up happened: the board reloaded the list and labelled it.
  await expect.poll(async () => (await readTrace(page)).includes('stream-resync'), { timeout: 15_000 }).toBe(true);
  expect(await readTrace(page)).toContain('cursor_expired');

  // The visible order is unchanged ...
  expect(await cardOrder(page, 'doing')).toEqual(orderBefore);
  // ... the window has not been scrolled ...
  expect(await scrollY(page)).toBe(scrollBefore);
  // ... and the card the viewer was reading has not moved on the screen.
  expect(Math.abs((await cardTop(page, READER)) - topBefore)).toBeLessThanOrEqual(2);
});

test('a background catch-up keeps the card the viewer is reading in place when the content above it changes', async ({ page }) => {
  const api = await installApi(page);
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-1')).toBeVisible();
  await scrollToReader(page);

  const topBefore = await cardTop(page, READER);
  const scrollBefore = await scrollY(page);
  expect(scrollBefore).toBeGreaterThan(0);

  // A card ABOVE the reader grows: its title now wraps onto more lines, so
  // without a scroll anchor the reader's card slides down the screen - the
  // "jump" the report describes.
  api.changeTitle('board-doing-2', 'A fleet write made this card much taller than it was before');
  await releaseStream(api, resyncFrame('replay_truncated'));

  await expect.poll(async () => (await readTrace(page)).includes('stream-resync'), { timeout: 15_000 }).toBe(true);

  // The reader's card is still where it was: the board moved the window by
  // as much as the content above it grew.
  expect(Math.abs((await cardTop(page, READER)) - topBefore)).toBeLessThanOrEqual(2);
  expect(await scrollY(page)).toBeGreaterThan(scrollBefore);
});

test('a card whose own status changed moves when the board catches up', async ({ page }) => {
  const api = await installApi(page);
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-3')).toBeVisible();
  const orderBefore = await cardOrder(page, 'doing');

  // The card's own status changed: that is information the viewer asked for,
  // so the card moves to the column its new status belongs to.
  api.changeStatus('board-doing-3', 'acceptance');
  await releaseStream(api, resyncFrame('cursor_expired'));

  await expect(page.getByTestId('card-board-doing-3')).toBeVisible();
  await expect(page.getByTestId('column-acceptance').getByTestId('card-board-doing-3')).toBeVisible();
  await expect(page.getByTestId('column-doing').getByTestId('card-board-doing-3')).toHaveCount(0);

  // The cards the viewer was reading did not move.
  const orderAfter = await cardOrder(page, 'doing');
  expect(orderAfter).toEqual(orderBefore.filter((id) => id !== 'card-board-doing-3'));
  expect(orderAfter).toEqual([
    'card-board-doing-1', 'card-board-doing-2', 'card-board-doing-4', 'card-board-doing-5',
    'card-board-doing-6', 'card-board-doing-7', 'card-board-doing-8'
  ]);
});

/**
 * WHICH element scrolls vertically in the board view - and therefore which
 * element the scroll anchor has to drive.
 *
 * This is a canary, not a style test. The anchor drives the PAGE today,
 * because the app shell carries `min-height: 100vh`, which is a FLOOR and
 * not a definite height: the flex chain is therefore not bounded, so
 * `.board-wrap` grows to fit its cards and the DOCUMENT scrolls. The
 * board-wrap computes `overflow-y: auto` out of its `overflow-x: auto`
 * (CSS computes a `visible` axis to `auto` as soon as the other axis is
 * not `visible`), so it is one definite height away from becoming the
 * vertical scroller - and the anchor, which drives the window, would go
 * inert at that point: `window.scrollBy(0, delta)` moves a window that has
 * nothing to move, and a `scroll` listener on the window never hears an
 * element's scroll (an element's `scroll` event does not bubble).
 *
 * The assertions pin the fact so that such a change cannot pass
 * unnoticed: if this test fails, the scroll anchor has to follow the
 * scroller instead of assuming the window.
 */
test('the board view scrolls in the element the scroll anchor drives', async ({ page }) => {
  await installApi(page);
  await page.goto('/');
  await expect(page.getByTestId('card-board-doing-8')).toBeVisible();

  const metrics = await page.evaluate(() => {
    const wrap = document.querySelector('.board-wrap');
    return {
      innerHeight: window.innerHeight,
      documentScrollHeight: document.documentElement.scrollHeight,
      boardWrapClientHeight: wrap ? wrap.clientHeight : null,
      boardWrapScrollHeight: wrap ? wrap.scrollHeight : null,
      boardWrapOverflowY: wrap ? getComputedStyle(wrap).overflowY : null
    };
  });

  // The board-wrap is the HORIZONTAL scroller (that is why it carries
  // `overflow-x: auto`) and it has no vertical overflow today.
  expect(metrics.boardWrapOverflowY).toBe('auto');
  expect(metrics.boardWrapScrollHeight).toBe(metrics.boardWrapClientHeight);

  // The PAGE scrolls ...
  expect(metrics.documentScrollHeight).toBeGreaterThan(metrics.innerHeight);

  // ... and it is the PAGE that moves the board: scroll the way the viewer
  // does and the card the viewer is reading rises by exactly the offset.
  const topBefore = await cardTop(page, READER);
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(async () => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const scrolled = await page.evaluate(() => window.scrollY);
  const topAfter = await cardTop(page, READER);
  expect(topBefore - topAfter).toBeCloseTo(scrolled, 0);
});

/**
 * The other trigger AC1 names: the FALLBACK-INTERVAL POLL.
 *
 * The poll is the trigger the server has no part in - the board reloads the
 * list because its timer said so, with no frame, no reason and no cursor.
 * It is also the trigger the board hits most often: every poll is a
 * conditional read and the list ETag changes whenever ANY task in the fleet
 * changes, so a poll almost always answers 200 and hands the list back in a
 * different order than the board is showing.
 *
 * The poll fires on a TIMER, so the clock is faked: a suite should not carry
 * a 30-second wait to prove something that a timer decides.
 */
test('the fallback-interval poll does not move the cards the viewer is reading', async ({ page }) => {
  await page.clock.install();
  const api = await installApi(page, { streamMode: 'fail' });
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-1')).toBeVisible();
  await expect(page.getByTestId('card-board-doing-8')).toBeVisible();

  const orderBefore = await cardOrder(page, 'doing');
  expect(orderBefore).toEqual([
    'card-board-doing-1', 'card-board-doing-2', 'card-board-doing-3', 'card-board-doing-4',
    'card-board-doing-5', 'card-board-doing-6', 'card-board-doing-7', 'card-board-doing-8'
  ]);

  // From here on time only moves when this test says so.
  // The clock is PAUSED at the page's own now, not at the host's: the
  // fake clock was installed earlier, so the host's `new Date()` can be
  // BEHIND it - and `pauseAt` refuses to fast-forward to the past.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()));

  await scrollToReaderWithClock(page);
  const topBefore = await cardTop(page, READER);
  const scrollBefore = await scrollY(page);
  expect(scrollBefore).toBeGreaterThan(0);

  // A fleet write to a card the viewer is reading: its own display-relevant
  // fields are untouched, only `updatedAt` moves - so the server hands the
  // list back in a different order.
  api.bumpUpdatedAt('board-doing-3');

  // The poll fires. No server frame is involved: the board reloads because
  // its timer said so.
  await page.clock.runFor(30_000);

  // The catch-up happened, and the trace says it was the POLL and not a
  // resync frame - the distinction AC1 asks for, made by the board itself.
  console.log('TRACE>>>', await readTrace(page));
  await expect.poll(async () => (await readTrace(page)).includes('fallback-poll'), { timeout: 15_000 }).toBe(true);

  // The visible order is unchanged ...
  expect(await cardOrder(page, 'doing')).toEqual(orderBefore);
  // ... the window has not been scrolled ...
  expect(await scrollY(page)).toBe(scrollBefore);
  // ... and the card the viewer was reading has not moved on the screen.
  expect(Math.abs((await cardTop(page, READER)) - topBefore)).toBeLessThanOrEqual(2);
});

test('the fallback-interval poll keeps the card the viewer is reading in place when the content above it changes', async ({ page }) => {
  await page.clock.install();
  const api = await installApi(page, { streamMode: 'fail' });
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-1')).toBeVisible();
  // The clock is PAUSED at the page's own now, not at the host's: the
  // fake clock was installed earlier, so the host's `new Date()` can be
  // BEHIND it - and `pauseAt` refuses to fast-forward to the past.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()));
  await scrollToReaderWithClock(page);

  const topBefore = await cardTop(page, READER);
  const scrollBefore = await scrollY(page);
  expect(scrollBefore).toBeGreaterThan(0);

  // A card ABOVE the reader grows: its title now wraps onto more lines, so
  // without a scroll anchor the reader's card slides down the screen - the
  // "jump" the report describes.
  api.changeTitle('board-doing-2', 'A fleet write made this card much taller than it was before');

  await page.clock.runFor(30_000);

  await expect.poll(async () => (await readTrace(page)).includes('fallback-poll'), { timeout: 15_000 }).toBe(true);

  // The reader's card is still where it was: the board moved the window by
  // as much as the content above it grew.
  expect(Math.abs((await cardTop(page, READER)) - topBefore)).toBeLessThanOrEqual(2);
  expect(await scrollY(page)).toBeGreaterThan(scrollBefore);
});

test('a card whose own status changed moves when the board catches up on a poll', async ({ page }) => {
  await page.clock.install();
  const api = await installApi(page, { streamMode: 'fail' });
  await page.goto('/');

  await expect(page.getByTestId('card-board-doing-3')).toBeVisible();
  const orderBefore = await cardOrder(page, 'doing');
  // The clock is PAUSED at the page's own now, not at the host's: the
  // fake clock was installed earlier, so the host's `new Date()` can be
  // BEHIND it - and `pauseAt` refuses to fast-forward to the past.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()));

  // The card's own status changed: that is information the viewer asked for,
  // so the card moves to the column its new status belongs to - even when
  // the catch-up that carried the change was a timer, not a server frame.
  api.changeStatus('board-doing-3', 'acceptance');
  await page.clock.runFor(30_000);

  await expect(page.getByTestId('column-acceptance').getByTestId('card-board-doing-3')).toBeVisible();
  await expect(page.getByTestId('column-doing').getByTestId('card-board-doing-3')).toHaveCount(0);

  // The cards the viewer was reading did not move.
  const orderAfter = await cardOrder(page, 'doing');
  expect(orderAfter).toEqual(orderBefore.filter((id) => id !== 'card-board-doing-3'));
});
