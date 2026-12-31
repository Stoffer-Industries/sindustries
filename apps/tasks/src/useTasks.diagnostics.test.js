import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTasks, reconcileTaskRows, formatDiagnostics } from './useTasks';
import { fetchTask, fetchTasks, openTaskChangeStream } from './tasksApi';

// Task 19690ed8 - the board visibly refreshes/jumps while Tom is watching
// it. Two things are under test here:
//
//  1. Every reload the board performs is labelled with a CAUSE and a
//     timestamp, and the stream's resync REASON is no longer thrown away.
//     Before this, all six reload call sites looked identical from the
//     viewer's seat and the server's `cursor_expired` / `replay_truncated` /
//     `pending_overflow` / `lag_timeout` reasons never left the frame.
//  2. A background catch-up reconciles BY ID instead of replacing the whole
//     array, so a write to an unrelated task cannot move the card the
//     viewer is reading.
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
// A stable options object: a fresh object on every render would change the
// hook's internals and re-run the poll effect.
const FAST_POLL = { refreshIntervalMs: 1000 };

function task(id, extra = {}) {
  return { id, title: `task ${id}`, status: 'open', ...extra };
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

describe('useTasks board diagnostics', () => {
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

  it('labels the initial load and keeps a timestamped trace', async () => {
    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    expect(result.current.diagnostics.length).toBeGreaterThan(0);
    // The trace is chronological, so the stream's first transition can sit
    // in front of the load: the entry is looked up by cause, not position.
    const initial = result.current.diagnostics.find((entry) => entry.cause === 'initial');
    expect(initial).toBeDefined();
    expect(initial.cause).toBe('initial');
    expect(initial.outcome).toBe('reloaded');
    expect(Date.parse(initial.at)).not.toBeNaN();
  });

  it('records the resync reason the server sends instead of dropping it', async () => {
    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    await act(async () => {
      emitFrame({ event: 'hello', id: '41253', data: { cursor: '41253' } });
    });
    await act(async () => {
      emitFrame({
        event: 'resync',
        id: '41254',
        data: { reason: 'cursor_expired', cursor: '41254' }
      });
    });
    await flush();

    const resync = result.current.diagnostics.find((entry) => entry.cause === 'stream-resync');
    expect(resync).toBeDefined();
    expect(resync.reason).toBe('cursor_expired');
    expect(resync.cursor).toBe('41254');
  });

  it('never grows the trace past its bound', async () => {
    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    for (let i = 0; i < 60; i += 1) {
      await act(async () => {
        await result.current.reloadTasks({ background: true });
      });
    }

    expect(result.current.diagnostics.length).toBeLessThanOrEqual(50);
  });

  it('does not replace the board when a background reload returns the same rows', async () => {
    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    const before = result.current.tasks;
    await act(async () => {
      await result.current.reloadTasks({ background: true });
    });

    expect(result.current.tasks).toBe(before);
  });

  it('reports the last reload so the board can tell a catch-up from a user load', async () => {
    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    // The mount load is a user-visible load.
    expect(result.current.lastReload.cause).toBe('initial');
    expect(result.current.lastReload.background).toBe(false);

    await act(async () => {
      await result.current.reloadTasks({ background: true, cause: 'stream-resync' });
    });

    // A background catch-up is flagged as such: the board must not move
    // what the viewer is reading when it happens.
    expect(result.current.lastReload.cause).toBe('stream-resync');
    expect(result.current.lastReload.background).toBe(true);
  });

  it('records the stream lifecycle so a fallback reload is explainable', async () => {
    // The stream cannot be established: the board degrades to polling.
    openTaskChangeStream.mockRejectedValue(new Error('stream down'));

    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();

    const fallback = result.current.diagnostics.find(
      (entry) => entry.cause === 'stream-status' && entry.status === 'fallback'
    );
    expect(fallback).toBeDefined();
    expect(fallback.from).toBe('connecting');
    expect(result.current.streamStatus).toBe('fallback');
  });

  it('labels the fallback-interval poll as its own trigger', async () => {
    openTaskChangeStream.mockRejectedValue(new Error('stream down'));

    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();
    expect(result.current.streamStatus).toBe('fallback');

    await act(async () => {
      vi.advanceTimersByTime(30000);
    });
    await flush();

    // AC1 names this trigger explicitly ("resync reason, or fallback-interval
    // poll"), so it must not be indistinguishable from the ordinary poll.
    const poll = result.current.diagnostics.find((entry) => entry.cause === 'fallback-poll');
    expect(poll).toBeDefined();
    expect(poll.intervalMs).toBe(30000);
    expect(poll.streamStatus).toBe('fallback');
    expect(result.current.diagnostics.some((entry) => entry.cause === 'poll')).toBe(false);
  });

  it('labels the poll as the fallback poll while a reconnect attempt is in flight', async () => {
    // The stream cannot be established, and then it KEEPS TRYING: the
    // first attempt rejects (the board drops to `fallback`), and the retry
    // that follows is still in flight when the poll fires - so the status
    // says `connecting` while the board is polling because the stream is
    // down. The old fixture never modelled the retry, which is why the
    // unit layer called this trigger an ordinary `poll`.
    openTaskChangeStream
      .mockRejectedValueOnce(new Error('stream down'))
      .mockImplementation(() => new Promise(() => {}));

    const { result } = renderHook(() => useTasks(FILTERS));
    await flush();
    expect(result.current.streamStatus).toBe('fallback');

    // The reconnect fires 1 s later and stays in flight.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(result.current.streamStatus).toBe('connecting');

    // The poll fires 30 s in, while the retry is still in flight.
    await act(async () => {
      vi.advanceTimersByTime(30000);
    });
    await flush();

    // AC1 asks which trigger fired, and a trace that says `poll` here
    // cannot answer it: the board was NOT live, and this reload was a
    // timer with no server frame in it.
    const poll = result.current.diagnostics.find((entry) => entry.cause === 'fallback-poll');
    expect(poll).toBeDefined();
    expect(poll.intervalMs).toBe(30000);
    expect(poll.streamStatus).toBe('connecting');
    expect(poll.streamDown).toBe(true);
    expect(result.current.diagnostics.some((entry) => entry.cause === 'poll')).toBe(false);
  });

  it('keeps the ordinary auto-refresh poll distinct from the fallback poll', async () => {
    const { result } = renderHook(() => useTasks(FILTERS, FAST_POLL));
    await flush();

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();

    const poll = result.current.diagnostics.find((entry) => entry.cause === 'poll');
    expect(poll).toBeDefined();
    expect(poll.intervalMs).toBe(1000);
    expect(result.current.diagnostics.some((entry) => entry.cause === 'fallback-poll')).toBe(false);
  });
});

describe('reconcileTaskRows', () => {
  it('returns the same array when nothing changed', () => {
    const current = [task('a'), task('b')];
    const incoming = [task('a'), task('b')];
    expect(reconcileTaskRows(current, incoming)).toBe(current);
  });

  it('keeps a card in place when an unrelated task changed', () => {
    const current = [task('a'), task('b'), task('c')];
    // The API returns the rows in a different order, and `b` changed.
    const incoming = [task('c'), task('b', { title: 'task b edited' }), task('a')];
    const next = reconcileTaskRows(current, incoming);

    expect(next.map((row) => row.id)).toEqual(['a', 'b', 'c']);
    expect(next.find((row) => row.id === 'b').title).toBe('task b edited');
  });

  it('drops a row that is gone and appends a row that is new', () => {
    const current = [task('a'), task('b')];
    const next = reconcileTaskRows(current, [task('b'), task('c')]);
    expect(next.map((row) => row.id)).toEqual(['b', 'c']);
  });

  it('keeps the previous row object for a row that did not change', () => {
    const current = [task('a'), task('b')];
    const incoming = [task('a'), task('b', { title: 'task b edited' })];
    const next = reconcileTaskRows(current, incoming);
    // The card the viewer is reading is not re-created under them: the
    // untouched row keeps its identity, so React does not re-render it.
    expect(next[0]).toBe(current[0]);
    expect(next[1]).not.toBe(current[1]);
  });

  it('puts a row that comes BACK at the index it held, not at the tail', () => {
    const positions = new Map();
    let current = [task('a'), task('b'), task('c')];
    current = reconcileTaskRows(current, current, positions);
    // `b` is archived: it leaves the board.
    current = reconcileTaskRows(current, [task('a'), task('c')], positions);
    expect(current.map((row) => row.id)).toEqual(['a', 'c']);
    // `b` is unarchived and the API returns it LAST. It goes back to the
    // slot it held, so the array order the board had is the array order
    // it has again.
    const next = reconcileTaskRows(current, [task('a'), task('c'), task('b')], positions);
    expect(next.map((row) => row.id)).toEqual(['a', 'b', 'c']);
  });

  it('appends a row the board has never shown in the order the API returned it', () => {
    const positions = new Map();
    const current = [task('a')];
    const next = reconcileTaskRows(current, [task('a'), task('x'), task('y')], positions);
    expect(next.map((row) => row.id)).toEqual(['a', 'x', 'y']);
  });

  it('appends a returning row at the tail when no position map is given', () => {
    // The map is optional: without it the function cannot tell a row that
    // comes back from a row the board has never shown.
    const current = [task('a'), task('c')];
    const next = reconcileTaskRows(current, [task('a'), task('c'), task('b')]);
    expect(next.map((row) => row.id)).toEqual(['a', 'c', 'b']);
  });
});

describe('formatDiagnostics', () => {
  it('renders one timestamped line per event', () => {
    const text = formatDiagnostics([
      { at: '2026-12-27T15:00:00.000Z', cause: 'stream-resync', reason: 'lag_timeout', cursor: '41254' }
    ]);
    expect(text).toContain('2026-12-27T15:00:00.000Z');
    expect(text).toContain('stream-resync');
    expect(text).toContain('reason=lag_timeout');
    expect(text).toContain('cursor=41254');
  });

  it('returns an empty string for no events', () => {
    expect(formatDiagnostics([])).toBe('');
  });
});
