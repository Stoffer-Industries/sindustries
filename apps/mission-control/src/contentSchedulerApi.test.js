import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { getAccessTokenMock } = vi.hoisted(() => ({ getAccessTokenMock: vi.fn() }));
vi.mock('./auth/token.js', () => ({ getAccessToken: getAccessTokenMock }));

import {
  createItem,
  fetchPrincipal,
  updateItem,
  approveItem,
  unapproveItem,
  publishItem,
  removeItem,
  reorderItems,
  listItems,
  getTodayStatus,
  contentSchedulerApiBaseUrl
} from './contentSchedulerApi.js';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockResponse = (data, ok = true) => ({
  ok,
  json: vi.fn().mockResolvedValue({ data })
});

describe('contentSchedulerApiBaseUrl', () => {
  const originalPort = window.location.port;

  beforeEach(() => {
    delete import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL;
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: { port: originalPort },
      configurable: true
    });
  });

  function setPort(port) {
    Object.defineProperty(window, 'location', {
      value: { port },
      configurable: true
    });
  }

  it('returns the build-time scheduler service override when set', () => {
    import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL = 'https://scheduler.example.com/api/v1';
    setPort('5175');
    expect(contentSchedulerApiBaseUrl()).toBe('https://scheduler.example.com/api/v1');
  });

  it('maps the Mission Control dev modes to the scheduler service ports', () => {
    setPort('5175');
    expect(contentSchedulerApiBaseUrl()).toBe('http://localhost:4004/api/v1');
    setPort('5176');
    expect(contentSchedulerApiBaseUrl()).toBe('http://localhost:4003/api/v1');
  });

  it('falls back to the scheduler service dev port on unknown ports', () => {
    setPort('9999');
    expect(contentSchedulerApiBaseUrl()).toBe('http://localhost:4003/api/v1');
  });
});

// The Content Scheduler API runs on a different port than Mission Control —
// a cross-origin request. The browser credential is now a Clerk session
// bearer token (the shared Sindustries identity), not a cookie: every
// request carries `Authorization: Bearer <token>` and no cookie is sent.
describe('contentSchedulerApi requests carry the Clerk session bearer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL;
    getAccessTokenMock.mockResolvedValue('clerk-session-jwt');
  });

  it('createItem', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await createItem({ body: 'hi', source: 'manual', scheduledFor: '2026-08-20T00:00:00Z' });
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('updateItem (drag-to-reschedule)', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await updateItem(1, { scheduledFor: '2026-08-21T00:00:00Z' });
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('approveItem', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await approveItem(1, 'Tom');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('unapproveItem', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await unapproveItem(1, 'Tom');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('publishItem', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await publishItem(1, 'Tom');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('removeItem', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));
    await removeItem(1, 'Tom');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('reorderItems', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(null));
    await reorderItems([1, 2, 3], 'Tom');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('gates the READ surface with the same bearer', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse([]));
    await listItems('scheduled');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('gates today-status with the same bearer', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({}));
    await getTodayStatus();
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('performs no fetch when the token cannot be acquired', async () => {
    getAccessTokenMock.mockRejectedValue(new Error('Authentication is not ready'));
    await expect(listItems('scheduled')).rejects.toThrow('Authentication is not ready');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// Thread create + update shape (task 1016cbff PR B). The MC client
// splits the create payload by kind: thread items send `parts` and omit
// `body`; single-tweet items send `body`. The server validates the
// discrimination and rejects mixed shape; the client matches.
describe('createItem thread payload (task 1016cbff PR B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL;
    getAccessTokenMock.mockResolvedValue('clerk-session-jwt');
  });

  it('sends `parts` (not `body`) when kind=thread', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1, kind: 'thread' }));
    await createItem({
      kind: 'thread',
      parts: [{ body: 'Root' }, { body: 'Reply' }],
      source: 'manual',
      scheduledFor: '2026-09-09T10:00:00Z'
    });
    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.kind).toBe('thread');
    expect(callBody.parts).toEqual([{ body: 'Root' }, { body: 'Reply' }]);
    expect('body' in callBody).toBe(false);
  });

  it('sends `body` (not `parts`) when kind=single', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: 1, kind: 'scheduled' }));
    await createItem({
      kind: 'scheduled',
      body: 'Single tweet',
      source: 'manual'
    });
    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.body).toBe('Single tweet');
    expect('parts' in callBody).toBe(false);
  });
});

// Browser manual publish + principal probe (task 7f3ba2e1, slice 2).
//
// The browser must never call the worker-owned publish route: that route
// demands the machine `x-actor-secret` credential in production. The
// browser calls its own `manual-publish` command, gated by the same
// Clerk-or-service bearer as every other browser route, and the tab asks
// the API who it is BEFORE it loads any scheduler data.
describe('contentSchedulerApi browser manual publish and principal probe', () => {
  const ITEM_ID = '11111111-2222-3333-4444-555555555555';

  beforeEach(() => {
    vi.clearAllMocks();
    delete import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL;
    getAccessTokenMock.mockResolvedValue('clerk-session-jwt');
  });

  it('publishes through the browser manual-publish route, never the worker route', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ id: ITEM_ID }));
    await publishItem(ITEM_ID);

    const url = mockFetch.mock.calls[0][0];
    expect(url).toContain(`/content-scheduler/items/${ITEM_ID}/manual-publish`);
    expect(url).not.toMatch(/\/items\/[^/]+\/publish$/);
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    // The verified principal is the only actor the server accepts for this
    // command, so the browser does not claim one.
    expect(mockFetch.mock.calls[0][1].headers['x-actor']).toBeUndefined();
  });

  it('probes the principal with the bearer before any data call', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ actor: 'Tom', kind: 'clerk_session' }));
    const principal = await fetchPrincipal();

    expect(principal).toEqual({ actor: 'Tom', kind: 'clerk_session' });
    expect(mockFetch.mock.calls[0][0]).toContain('/auth/principal');
    expect(mockFetch.mock.calls[0][1].headers.authorization).toBe('Bearer clerk-session-jwt');
    expect(mockFetch.mock.calls[0][1].credentials).toBeUndefined();
  });

  it('preserves the structured 403 refusal', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: vi.fn().mockResolvedValue({
        error: { code: 'AUTH_FORBIDDEN', message: 'Not authorized for the content scheduler' }
      })
    });

    await expect(fetchPrincipal()).rejects.toMatchObject({
      status: 403,
      code: 'AUTH_FORBIDDEN'
    });
  });

  it('preserves the structured 401 refusal', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: vi.fn().mockResolvedValue({
        error: { code: 'AUTH_REQUIRED', message: 'A valid session or service credential is required' }
      })
    });

    await expect(fetchPrincipal()).rejects.toMatchObject({
      status: 401,
      code: 'AUTH_REQUIRED'
    });
  });

  it('reports a token-acquisition failure with its own code, a null status, and no fetch', async () => {
    // `getAccessToken()` throws a plain Error: it has no `body` and no
    // HTTP status. The client must not read either off the error.
    getAccessTokenMock.mockRejectedValue(new Error('Authentication is not ready'));

    await expect(fetchPrincipal()).rejects.toMatchObject({
      code: 'AUTH_UNAVAILABLE',
      status: null
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
