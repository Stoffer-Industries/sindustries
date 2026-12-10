import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../contentSchedulerApi.js', () => ({
  listItems: vi.fn(),
  createItem: vi.fn(),
  updateItem: vi.fn(),
  approveItem: vi.fn(),
  unapproveItem: vi.fn(),
  publishItem: vi.fn(),
  removeItem: vi.fn(),
  getTodayStatus: vi.fn()
}));

import { listItems, getTodayStatus } from '../contentSchedulerApi.js';
import { useContentScheduler, SCHEDULER_POLL_INTERVAL_MS } from './useContentScheduler.js';

// jsdom exposes `visibilityState` as a getter-only property.
function setVisibility(value) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

async function mount() {
  const view = renderHook(() => useContentScheduler());
  // Let the mount effect's first reload settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return view;
}

describe('useContentScheduler polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listItems.mockReset();
    getTodayStatus.mockReset();
    setVisibility('visible');
    listItems.mockResolvedValue([]);
    getTodayStatus.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls on the 30s cadence and not on the old 10s one', async () => {
    await mount();
    expect(listItems).toHaveBeenCalledTimes(1);

    // The old cadence must be gone: 10s is not a refresh point any more.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(listItems).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULER_POLL_INTERVAL_MS - 10_000);
    });
    expect(listItems).toHaveBeenCalledTimes(2);
  });

  it('does no interval work while the tab is hidden', async () => {
    await mount();
    expect(listItems).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listItems).toHaveBeenCalledTimes(1);
  });

  it('refreshes immediately when the tab becomes visible again', async () => {
    await mount();
    expect(listItems).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(listItems).toHaveBeenCalledTimes(2);
  });

  it('refreshes immediately on window focus', async () => {
    await mount();
    expect(listItems).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(listItems).toHaveBeenCalledTimes(2);
  });
});
