import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTaskChangeStream } from './useTaskChangeStream';
import { openTaskChangeStream } from '../tasksApi';

vi.mock('../tasksApi', () => ({
  openTaskChangeStream: vi.fn()
}));

function frame(event, id, data) {
  return { event, id, data };
}

// jsdom exposes visibilityState as a getter-only property.
function setVisibility(value) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

describe('useTaskChangeStream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    openTaskChangeStream.mockReset();
    setVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens the stream and reports live once the hello frame arrives', async () => {
    let emit;
    openTaskChangeStream.mockImplementation((options) => {
      emit = options.onFrame;
      return new Promise(() => {});
    });

    const onTaskChange = vi.fn();
    const { result } = renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange, onResync: vi.fn() }));

    expect(openTaskChangeStream).toHaveBeenCalledTimes(1);
    expect(openTaskChangeStream.mock.calls[0][0].lastEventId).toBeNull();

    await act(async () => {
      emit(frame('hello', '41253', { cursor: '41253' }));
    });

    expect(result.current.status).toBe('live');
  });

  it('passes the changed task ids and their kinds to onTaskChange', async () => {
    let emit;
    openTaskChangeStream.mockImplementation((options) => {
      emit = options.onFrame;
      return new Promise(() => {});
    });

    const onTaskChange = vi.fn();
    renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange, onResync: vi.fn() }));

    await act(async () => {
      emit(frame('task-change', '41254', { taskIds: ['a', 'b'], kinds: ['updated'] }));
    });

    expect(onTaskChange).toHaveBeenCalledWith(['a', 'b'], ['updated']);
  });

  it('reports a resync frame so the caller can reload the full list', async () => {
    let emit;
    openTaskChangeStream.mockImplementation((options) => {
      emit = options.onFrame;
      return new Promise(() => {});
    });

    const onResync = vi.fn();
    renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange: vi.fn(), onResync }));

    await act(async () => {
      emit(frame('resync', '41500', { reason: 'cursor_expired' }));
    });

    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('falls back and reconnects with the last cursor it saw', async () => {
    let emit;
    openTaskChangeStream.mockImplementation((options) => {
      emit = options.onFrame;
      return Promise.reject(new Error('boom'));
    });

    const { result } = renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange: vi.fn(), onResync: vi.fn() }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status).toBe('fallback');

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(openTaskChangeStream).toHaveBeenCalledTimes(2);
    expect(openTaskChangeStream.mock.calls[1][0].lastEventId).toBeNull();
  });

  it('sends the retained cursor as Last-Event-ID on reconnect', async () => {
    openTaskChangeStream.mockImplementation((options) => {
      // The stream delivers its cursor and then drops.
      options.onFrame(frame('hello', '41253', { cursor: '41253' }));
      return Promise.reject(new Error('boom'));
    });

    renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange: vi.fn(), onResync: vi.fn() }));

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(openTaskChangeStream).toHaveBeenCalledTimes(2);
    expect(openTaskChangeStream.mock.calls[1][0].lastEventId).toBe('41253');
  });

  it('closes the stream while the tab is hidden and reconnects when it is visible again', async () => {
    let capturedSignal;
    openTaskChangeStream.mockImplementation((options) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    });

    const { result } = renderHook(() => useTaskChangeStream({ enabled: true, onTaskChange: vi.fn(), onResync: vi.fn() }));

    expect(capturedSignal.aborted).toBe(false);

    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(capturedSignal.aborted).toBe(true);
    expect(result.current.status).toBe('idle');

    await act(async () => {
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(openTaskChangeStream).toHaveBeenCalledTimes(2);
  });

  it('does not connect when the stream is disabled', () => {
    const { result } = renderHook(() => useTaskChangeStream({ enabled: false, onTaskChange: vi.fn(), onResync: vi.fn() }));

    expect(openTaskChangeStream).not.toHaveBeenCalled();
    expect(result.current.status).toBe('idle');
  });
});
