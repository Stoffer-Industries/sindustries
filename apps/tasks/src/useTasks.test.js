import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTasks } from './useTasks';
import { fetchTask, fetchTasks, openTaskChangeStream } from './tasksApi';

vi.mock('./tasksApi', () => ({
  fetchTasks: vi.fn(),
  fetchTask: vi.fn(),
  openTaskChangeStream: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  archiveTask: vi.fn(),
  createTaskComment: vi.fn()
}));

// A stable filters object: a fresh object on every render would change
// `reloadTasks`' identity and re-trigger the mount effect forever.
const FILTERS = { status: 'open' };

function task(id, extra = {}) {
  return { id, title: `task ${id}`, status: 'open', ...extra };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// jsdom exposes visibilityState as a getter-only property.
function setVisibility(value) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useTasks targeted refresh', () => {
  let emitFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchTasks.mockReset();
    fetchTask.mockReset();
    openTaskChangeStream.mockReset();
    emitFrame = null;
    setVisibility('visible');

    fetchTasks.mockResolvedValue({ tasks: [task('a'), task('b')], etag: null, notModified: false });
    fetchTask.mockImplementation(async (id) => task(id, { refreshed: true }));
    openTaskChangeStream.mockImplementation((options) => {
      emitFrame = options.onFrame;
      // The stream stays open for the life of the test.
      return new Promise(() => {});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Mount the board and let the stream come up. Once the `hello` frame has
   * landed the stream is the fast path and the poll interval is off, so a
   * full-list call in a test can only come from an explicit list reload.
   */
  async function mountBoard(options = {}) {
    const view = renderHook(() => useTasks(FILTERS, options));
    await flush();
    expect(fetchTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitFrame({ event: 'hello', id: '41253', data: { cursor: '41253' } });
    });

    return view;
  }

  it('refreshes only the changed tasks and does not call the full-list endpoint', async () => {
    const { result } = await mountBoard();

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41254',
        data: { taskIds: ['a', 'b'], kinds: ['updated'] }
      });
    });
    await flush();

    expect(fetchTask).toHaveBeenCalledTimes(2);
    expect(fetchTask).toHaveBeenCalledWith('a');
    expect(fetchTask).toHaveBeenCalledWith('b');
    // The full list was fetched once, for the initial load, and never again.
    expect(fetchTasks).toHaveBeenCalledTimes(1);
    // The targeted result reached local state.
    expect(result.current.tasks.every((entry) => entry.refreshed === true)).toBe(true);
  });

  it('does not refresh a task that has an unsaved draft', async () => {
    const { result } = await mountBoard({ getDirtyTaskIds: () => ['b'] });

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41254',
        data: { taskIds: ['a', 'b'], kinds: ['updated'] }
      });
    });
    await flush();

    expect(fetchTask).toHaveBeenCalledTimes(1);
    expect(fetchTask).toHaveBeenCalledWith('a');
    expect(fetchTask).not.toHaveBeenCalledWith('b');
    expect(fetchTasks).toHaveBeenCalledTimes(1);

    const dirty = result.current.tasks.find((entry) => entry.id === 'b');
    const clean = result.current.tasks.find((entry) => entry.id === 'a');
    expect(dirty.refreshed).toBeUndefined();
    expect(clean.refreshed).toBe(true);
  });

  it('reloads the full list on a resync frame', async () => {
    await mountBoard();

    await act(async () => {
      emitFrame({ event: 'resync', id: '41500', data: { reason: 'cursor_expired' } });
    });
    await flush();

    expect(fetchTasks).toHaveBeenCalledTimes(2);
    expect(fetchTask).not.toHaveBeenCalled();
  });

  it('reloads the full list instead of many detail calls once the id count is too large', async () => {
    await mountBoard();

    const ids = Array.from({ length: 51 }, (_, index) => `t${index}`);
    await act(async () => {
      emitFrame({ event: 'task-change', id: '41255', data: { taskIds: ids, kinds: ['updated'] } });
    });
    await flush();

    expect(fetchTasks).toHaveBeenCalledTimes(2);
    expect(fetchTask).not.toHaveBeenCalled();
  });

  it('does not refresh anything while the tab is hidden', async () => {
    await mountBoard();

    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41256',
        data: { taskIds: ['a', 'b'], kinds: ['updated'] }
      });
    });
    await flush();

    expect(fetchTask).not.toHaveBeenCalled();
    expect(fetchTasks).toHaveBeenCalledTimes(1);
  });

  it('does not add a task that is not on the board to the visible list', async () => {
    const { result } = await mountBoard();

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41257',
        data: { taskIds: ['c'], kinds: ['created'] }
      });
    });
    await flush();

    expect(fetchTask).toHaveBeenCalledWith('c');
    expect(result.current.tasks.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('removes an archived task from the board instead of refreshing it', async () => {
    const { result } = await mountBoard();

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41258',
        data: { taskIds: ['a'], kinds: ['archived'] }
      });
    });
    await flush();

    // An archived task has no detail row any more (the detail endpoint
    // filters `archivedAt: null`), so it is removed rather than refreshed.
    expect(fetchTask).not.toHaveBeenCalled();
    expect(result.current.tasks.map((entry) => entry.id)).toEqual(['b']);
  });

  it('drops a task whose detail fetch answers 404', async () => {
    const { result } = await mountBoard();
    fetchTask.mockImplementation(async (id) => {
      if (id === 'a') {
        const error = new Error('Task not found');
        error.status = 404;
        throw error;
      }
      return task(id, { refreshed: true });
    });

    await act(async () => {
      emitFrame({
        event: 'task-change',
        id: '41259',
        data: { taskIds: ['a'], kinds: ['updated'] }
      });
    });
    await flush();

    expect(result.current.tasks.map((entry) => entry.id)).toEqual(['b']);
  });

  it('keeps the rows and the loading state when the server answers 304', async () => {
    const { result } = await mountBoard();
    const before = result.current.tasks;

    fetchTasks.mockResolvedValueOnce({ tasks: [], etag: 'W/"tasks-summary-v1-7-abc"', notModified: true });
    await act(async () => {
      await result.current.reloadTasks({ background: true });
    });

    // Same array identity: the rows on screen are untouched and the board
    // never flashes its loading state.
    expect(result.current.tasks).toBe(before);
    expect(result.current.isLoading).toBe(false);
  });

  it('overwrites hydrated card relations with a fresh compact summary', async () => {
    const { result } = await mountBoard();

    fetchTask.mockResolvedValueOnce(task('a', {
      description: 'detail stays cached',
      dependencyBlocked: true,
      attentionOwners: ['Quinn'],
      workflowGates: [{ gate: 'spec', owner: 'Tom', state: 'outstanding' }]
    }));
    await act(async () => {
      await result.current.refreshTask('a');
    });

    fetchTasks.mockResolvedValueOnce({
      tasks: [
        task('a', {
          dependencyBlocked: false,
          attentionOwners: ['Ash'],
          workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }]
        }),
        task('b')
      ],
      etag: 'W/"tasks-summary-v1-8-def"',
      notModified: false
    });
    await act(async () => {
      await result.current.reloadTasks({ background: true });
    });

    const refreshed = result.current.tasks.find((entry) => entry.id === 'a');
    expect(refreshed).toMatchObject({
      description: 'detail stays cached',
      dependencyBlocked: false,
      attentionOwners: ['Ash'],
      workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }]
    });
  });

  it('does not let an older detail response overwrite a newer summary projection', async () => {
    const { result } = await mountBoard();
    const detail = deferred();
    fetchTask.mockReturnValueOnce(detail.promise);

    let detailRequest;
    await act(async () => {
      detailRequest = result.current.refreshTask('a');
      await Promise.resolve();
    });

    fetchTasks.mockResolvedValueOnce({
      tasks: [
        task('a', {
          dependencyBlocked: false,
          attentionOwners: ['Ash'],
          workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }]
        }),
        task('b')
      ],
      etag: 'W/"tasks-summary-v2-9-policy-def"',
      notModified: false
    });
    await act(async () => {
      await result.current.reloadTasks({ background: true });
    });

    await act(async () => {
      detail.resolve(task('a', {
        description: 'older detail still hydrates editor fields',
        dependencyBlocked: true,
        attentionOwners: ['Quinn'],
        workflowGates: [{ gate: 'spec', owner: 'Tom', state: 'outstanding' }]
      }));
      await detailRequest;
    });

    expect(result.current.tasks.find((entry) => entry.id === 'a')).toMatchObject({
      description: 'older detail still hydrates editor fields',
      dependencyBlocked: false,
      attentionOwners: ['Ash'],
      workflowGates: [{ gate: 'qa_agent', owner: 'Ash', state: 'outstanding' }]
    });
  });

  it('polls the visible board at 30s', async () => {
    renderHook(() => useTasks(FILTERS, { enableStream: false }));
    await flush();
    expect(fetchTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(29000);
    });
    expect(fetchTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(fetchTasks).toHaveBeenCalledTimes(2);
  });
});
