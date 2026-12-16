import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../contentSchedulerApi.js', () => ({
  fetchPrincipal: vi.fn(),
  listItems: vi.fn(),
  createItem: vi.fn(),
  updateItem: vi.fn(),
  approveItem: vi.fn(),
  unapproveItem: vi.fn(),
  publishItem: vi.fn(),
  removeItem: vi.fn(),
  getTodayStatus: vi.fn()
}));

import { fetchPrincipal, listItems, getTodayStatus } from '../contentSchedulerApi.js';
import {
  useContentScheduler,
  SCHEDULER_AUTH_STATE,
  SCHEDULER_POLL_INTERVAL_MS
} from './useContentScheduler.js';

// jsdom exposes `visibilityState` as a getter-only property.
function setVisibility(value) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

async function mount() {
  const view = renderHook(() => useContentScheduler());
  // Let the mount effect's first reload settle.
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
  return view;
}

describe('useContentScheduler polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listItems.mockReset();
    getTodayStatus.mockReset();
    fetchPrincipal.mockReset();
    fetchPrincipal.mockResolvedValue({ actor: 'Tom', kind: 'clerk_session' });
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

// Authorization lifecycle (task 7f3ba2e1, slice 2).
//
// The tab asks the API who it is BEFORE it loads scheduler data. A
// verified-but-not-allowlisted subject gets a not-authorized state and no
// data; a failed authentication fails closed. In both cases any data
// already on screen is cleared.
describe('useContentScheduler authorization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listItems.mockReset();
    getTodayStatus.mockReset();
    fetchPrincipal.mockReset();
    setVisibility('visible');
    listItems.mockResolvedValue([]);
    getTodayStatus.mockResolvedValue({});
    fetchPrincipal.mockResolvedValue({ actor: 'Tom', kind: 'clerk_session' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('probes the principal before loading scheduler data', async () => {
    const callOrder = [];
    fetchPrincipal.mockImplementation(async () => {
      callOrder.push('probe');
      return { actor: 'Tom', kind: 'clerk_session' };
    });
    listItems.mockImplementation(async () => {
      callOrder.push('list');
      return [];
    });

    await mount();

    expect(callOrder[0]).toBe('probe');
    expect(callOrder).toContain('list');
    expect(fetchPrincipal).toHaveBeenCalledTimes(1);
  });

  it('renders the not-authorized state and loads no data on a 403', async () => {
    const forbidden = new Error('Not authorized for the content scheduler');
    forbidden.status = 403;
    forbidden.code = 'AUTH_FORBIDDEN';
    fetchPrincipal.mockRejectedValue(forbidden);

    const view = await mount();

    expect(view.result.current.authState).toBe(SCHEDULER_AUTH_STATE.FORBIDDEN);
    expect(view.result.current.items).toBeNull();
    expect(listItems).not.toHaveBeenCalled();
  });

  it('clears stale data when a later poll is refused with a 403', async () => {
    const view = await mount();
    expect(view.result.current.items).toEqual([]);

    const forbidden = new Error('Not authorized for the content scheduler');
    forbidden.status = 403;
    forbidden.code = 'AUTH_FORBIDDEN';
    listItems.mockRejectedValue(forbidden);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULER_POLL_INTERVAL_MS);
    });

    expect(view.result.current.authState).toBe(SCHEDULER_AUTH_STATE.FORBIDDEN);
    expect(view.result.current.items).toBeNull();
    expect(view.result.current.today).toBeNull();
  });

  it('fails closed with an authentication error when the token cannot be obtained', async () => {
    const unavailable = new Error('Authentication is not ready');
    unavailable.code = 'AUTH_UNAVAILABLE';
    unavailable.status = null;
    fetchPrincipal.mockRejectedValue(unavailable);

    const view = await mount();

    expect(view.result.current.authState).toBe(SCHEDULER_AUTH_STATE.ERROR);
    expect(view.result.current.items).toBeNull();
    expect(listItems).not.toHaveBeenCalled();
  });
});
